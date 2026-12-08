import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import * as vscode from 'vscode'
import { colorOf, type Desk } from './desk'
import { alone, blockedByChanges, branchesOf, carryTo, eachOf, fetchAll, git, look, pull, push, pushTarget, recentOf, switchTo, tagsOf, unpushed, type Branch, type PushTarget, type Repo } from './git'

const BACK = Symbol('back')
type Item = vscode.QuickPickItem & { go?: () => unknown }
const icon = (name: string) => new vscode.ThemeIcon(name)
const swatch = (repo: Repo): vscode.Uri =>
  vscode.Uri.parse(`data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect x="2" y="2" width="12" height="12" rx="3" fill="${colorOf(repo.name)}"/></svg>`).toString('base64')}`)
const line = (label: string): Item => ({ label, kind: vscode.QuickPickItemKind.Separator })
const ab = ({ ahead, behind }: Repo): string => [behind ? `↓${behind}` : '', ahead ? `↑${ahead}` : ''].filter(Boolean).join(' ')
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** A step of the menu: what was picked, the step back, or nothing. */
const choose = (title: string, placeholder: string, items: Item[], back: boolean): Promise<Item | typeof BACK | undefined> =>
  new Promise((done) => {
    const pick = vscode.window.createQuickPick<Item>()
    Object.assign(pick, { title, placeholder, items, matchOnDescription: true, buttons: back ? [vscode.QuickInputButtons.Back] : [] })
    const end = (with_: Item | typeof BACK | undefined) => { done(with_); pick.dispose() }
    pick.onDidTriggerButton(() => end(BACK))
    pick.onDidAccept(() => { if (pick.selectedItems[0]) end(pick.selectedItems[0]) })
    pick.onDidHide(() => end(undefined))
    pick.show()
  })

const badName = (name: string): string | undefined =>
  !name.trim() ? 'A branch needs a name.'
    : /[\s~^:?*[\\\x00-\x1f\x7f]|\.\.|@\{|\/\/|\/\.|^[-./]|[./]$|\.lock(\/|$)/.test(name.trim()) ? 'Git does not take a name like that.' : undefined

/** Every repository and its branches, the way JetBrains keeps them in one list. */
export class Branches {
  constructor(private readonly desk: Desk, private readonly openCommit: () => unknown) {}

  async open(): Promise<void> {
    if (!this.desk.ready) await this.desk.find()
    const [only] = this.desk.repos
    if (!only) { void vscode.window.showInformationMessage('There is no Git repository in this folder.'); return }
    if (this.desk.repos.length === 1) return this.openRepo(only.root, false)
    const items: Item[] = [
      { label: 'Update Project', description: 'pull every repository', iconPath: icon('repo-pull'), go: () => this.update() },
      { label: 'Commit…', iconPath: icon('git-commit'), go: this.openCommit },
      { label: 'Push…', iconPath: icon('repo-push'), go: () => this.push() },
      line(''),
      { label: 'New Branch…', iconPath: icon('add'), go: () => this.newBranch() },
      { label: 'Switch Several Repositories…', description: 'to a branch they share', iconPath: icon('git-branch'), go: () => this.switchMany() },
      line('Repositories'),
      ...this.desk.repos.map((repo): Item => ({
        label: repo.name, iconPath: swatch(repo),
        description: [repo.branch, ab(repo), repo.unfinished ? `${repo.unfinished} in progress` : '', repo.changes.some(({ kind }) => kind !== 'U') ? '●' : ''].filter(Boolean).join('  '),
        go: () => this.openRepo(repo.root, true),
      })),
    ]
    const picked = await choose('Branches', 'Search for repositories and actions', items, false)
    if (picked && picked !== BACK) await picked.go?.()
  }

  async openRepo(root: string, back: boolean): Promise<void> {
    const repo = this.desk.repo(root)
    if (!repo) return
    const [branches, recent] = await Promise.all([branchesOf(root), recentOf(root)]).catch(() => [[], []] as [Branch[], string[]])
    const local = branches.filter((one) => !one.remote)
    const lately = recent.flatMap((name) => local.filter((one) => one.name === name)).slice(0, 5)
    const item = (branch: Branch): Item => ({
      label: branch.name, iconPath: icon(branch.current ? 'star-full' : branch.remote ? 'cloud' : 'git-branch'),
      description: [branch.upstream, branch.track, branch.when].filter(Boolean).join(' · '),
      go: () => this.openBranch(repo, branch, back),
    })
    const picked = await choose(`${repo.name} – ${repo.branch}`, `Search for branches in ${repo.name}`, [
      ...(repo.unfinished ? [
        { label: `Continue the ${repo.unfinished}`, iconPath: icon('debug-continue'), go: () => this.desk.run(`Continue the ${repo.unfinished}`, root, () => alone(root, () => git(root, [repo.unfinished, '--continue'], { timeout: 600_000 }))) },
        { label: `Abort the ${repo.unfinished}`, iconPath: icon('discard'), go: async () => { if (await sure(`Abort the ${repo.unfinished} in ${repo.name}?`, 'What was resolved so far is lost.', 'Abort')) await this.desk.run(`Abort the ${repo.unfinished}`, root, () => alone(root, () => git(root, [repo.unfinished, '--abort']))) } },
        line(''),
      ] : []),
      { label: 'Update', description: ab(repo), iconPath: icon('repo-pull'), go: () => this.update([repo]) },
      { label: 'Push…', iconPath: icon('repo-push'), go: () => this.push([repo]) },
      { label: 'New Branch…', iconPath: icon('add'), go: () => this.newBranch(repo) },
      { label: 'New Worktree…', iconPath: icon('repo-forked'), go: () => this.newWorktree(repo, branches) },
      { label: 'Checkout Tag or Revision…', iconPath: icon('tag'), go: () => this.revision(repo) },
      line('Recent'), ...lately.map(item),
      line('Local'), ...local.filter((one) => !lately.includes(one)).map(item),
      line('Remote'), ...branches.filter((one) => one.remote).map(item),
    ], back)
    if (picked === BACK) return this.open()
    await picked?.go?.()
  }

  private async openBranch(repo: Repo, branch: Branch, back: boolean): Promise<void> {
    const { root } = repo
    const run = (title: string, ...args: string[]) => this.desk.run(title, root, () => alone(root, () => git(root, args, { timeout: 300_000 })))
    const items: Item[] = [
      ...(branch.current ? [
        { label: 'Update', iconPath: icon('repo-pull'), go: () => this.update([repo]) },
        { label: 'Push…', iconPath: icon('repo-push'), go: () => this.push([repo]) },
      ] : [{ label: 'Checkout', iconPath: icon('check'), go: () => this.checkout(repo, branch) }]),
      { label: `New Branch from '${branch.name}'…`, iconPath: icon('add'), go: () => this.newBranch(repo, branch.name) },
      ...(branch.current ? [] : [
        line(''),
        { label: `Merge '${branch.name}' into '${repo.branch}'`, iconPath: icon('git-merge'), go: () => run(`Merge '${branch.name}'`, 'merge', '--no-edit', branch.name) },
        { label: `Rebase '${repo.branch}' onto '${branch.name}'`, iconPath: icon('git-pull-request'), go: async () => { if (await sure(`Rebase '${repo.branch}' onto '${branch.name}'?`, 'It rewrites the commits of your branch.', 'Rebase')) await run(`Rebase onto '${branch.name}'`, 'rebase', branch.name) } },
      ]),
      ...(branch.remote ? [] : [line(''), { label: 'Rename…', iconPath: icon('edit'), go: () => this.rename(repo, branch) }]),
      ...(branch.remote || branch.current ? [] : [{ label: 'Delete', iconPath: icon('trash'), go: () => this.remove(repo, branch) }]),
    ]
    const picked = await choose(`${repo.name} – ${branch.name}`, branch.worktree ? `Checked out in ${branch.worktree}` : 'What to do with this branch', items, true)
    if (picked === BACK) return this.openRepo(root, back)
    await picked?.go?.()
  }

  /** Changes standing in the way are offered to be carried over, as JetBrains' smart checkout does. */
  private async checkout(repo: Repo, branch: Pick<Branch, 'name' | 'remote'>): Promise<void> {
    await vscode.workspace.saveAll(false)
    const { root, name } = repo
    const title = `Switch to '${branch.name}'`
    let blocked = false
    const gone = await this.desk.run(title, root, () => switchTo(root, branch).catch((error) => { if (!blockedByChanges(error)) throw error; blocked = true }))
    if (!gone || !blocked) return
    if (!await sure(`Your changes in ${name} stand in the way of '${branch.name}'`, 'They can be set aside, carried over and brought back on the other branch.', 'Carry Them Over')) return
    await this.desk.run(title, root, async () => {
      if (!await carryTo(root, branch.name, () => switchTo(root, branch))) {
        void vscode.window.showWarningMessage(`${name} is on '${branch.name}', but your changes do not fit there cleanly. They are safe in the Stash tab of the Commit view.`)
      }
    })
  }

  private async switchMany(): Promise<void> {
    const all = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Reading branches' }, () =>
      eachOf(this.desk.repos, async (repo) => ({ repo, branches: await branchesOf(repo.root).catch(() => [] as Branch[]) })))
    const owners = new Map<string, { repo: Repo; branch: Branch }[]>()
    for (const { repo, branches } of all) {
      // The one at hand before its like on a remote.
      for (const branch of [...branches].sort((a, b) => Number(a.remote) - Number(b.remote))) {
        const name = branch.remote ? branch.name.slice(branch.name.indexOf('/') + 1) : branch.name
        const list = owners.get(name) ?? []
        if (!list.some((one) => one.repo === repo)) owners.set(name, [...list, { repo, branch }])
      }
    }
    const shared = [...owners].filter(([, list]) => list.length > 1).sort((a, b) => b[1].length - a[1].length)
    const picked = await choose('Switch Several Repositories', 'Which branch to switch to', shared.map(([name, list]) => ({ label: name, description: `in ${list.length} of ${all.length} repositories`, iconPath: icon('git-branch') })), true)
    if (picked === BACK) return this.open()
    if (!picked) return
    const list = owners.get(picked.label)!.filter(({ repo }) => repo.branch !== picked.label)
    if (list.length === 0) { void vscode.window.showInformationMessage(`Every repository that has '${picked.label}' is on it already.`); return }
    const which = await this.which(list.map(({ repo }) => repo), `Switch to '${picked.label}' in`)
    for (const { repo, branch } of list) if (which?.includes(repo)) await this.checkout(repo, branch)
  }

  private async which(repos: Repo[], title: string, picked = true): Promise<Repo[] | undefined> {
    if (repos.length === 1) return repos
    const chosen = await vscode.window.showQuickPick(repos.map((repo) => ({ label: repo.name, description: repo.branch, picked, repo })), { title, canPickMany: true, placeHolder: 'Which repositories' })
    return chosen?.map(({ repo }) => repo)
  }

  async newBranch(repo?: Repo, from?: string): Promise<void> {
    const repos = repo ? [repo] : await this.which(this.desk.repos, 'New Branch in', false)
    if (!repos?.length) return
    const name = (await vscode.window.showInputBox({ title: `New Branch in ${repos.length === 1 ? repos[0]!.name : plural(repos.length, 'repository', 'repositories')}`, prompt: `From ${from ?? 'where each stands now'}`, placeHolder: 'feature/name', validateInput: badName }))?.trim()
    if (!name) return
    for (const { root } of repos) await this.desk.run(`New branch '${name}'`, root, () => alone(root, () => git(root, ['switch', '--no-track', '-c', name, ...(from ? [from] : [])])))
  }

  private async newWorktree(repo: Repo, branches: Branch[]): Promise<void> {
    const create: Item = { label: 'New branch…', iconPath: icon('add') }
    const picked = await choose(`New Worktree of ${repo.name}`, 'The branch to have in a folder of its own', [create, ...branches.filter((one) => !one.remote && !one.current && !one.worktree).map((one): Item => ({ label: one.name, iconPath: icon('git-branch') }))], true)
    if (picked === BACK) return this.openRepo(repo.root, true)
    if (!picked) return
    const isNew = picked === create
    const name = isNew ? (await vscode.window.showInputBox({ title: 'New Branch for the Worktree', validateInput: badName }))?.trim() : picked.label
    if (!name) return
    const typed = await vscode.window.showInputBox({
      title: 'Folder of the Worktree', value: join(dirname(repo.root), `${basename(repo.root)}-${name.replace(/[^\w.-]+/g, '-')}`),
      validateInput: (path) => (existsSync(path.trim()) ? 'There is something there already.' : undefined),
    })
    const path = typed?.trim().replace(/^~(?=\/)/, homedir())
    if (!path) return
    const made = await this.desk.run('New worktree', repo.root, () => alone(repo.root, () => git(repo.root, ['worktree', 'add', ...(isNew ? ['-b', name, '--', path] : ['--', path, name])], { timeout: 300_000 })))
    if (made && await vscode.window.showInformationMessage(`The worktree is in ${path}.`, 'Open in New Window')) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(path), { forceNewWindow: true })
  }

  private async revision(repo: Repo): Promise<void> {
    const other: Item = { label: 'Type a revision…', iconPath: icon('edit') }
    const picked = await choose(`Checkout in ${repo.name}`, 'A tag, or a commit to type', [other, ...(await tagsOf(repo.root)).map((label): Item => ({ label, iconPath: icon('tag') }))], true)
    if (picked === BACK) return this.openRepo(repo.root, true)
    if (!picked) return
    const rev = picked === other ? (await vscode.window.showInputBox({ title: 'Tag or Revision', validateInput: (text) => (text.trim().startsWith('-') ? 'Git does not take a name like that.' : undefined) }))?.trim() : `refs/tags/${picked.label}`
    if (rev) await this.desk.run(`Checkout ${rev.replace('refs/tags/', '')}`, repo.root, () => alone(repo.root, () => git(repo.root, ['switch', '--detach', rev])))
  }

  private async rename(repo: Repo, branch: Branch): Promise<void> {
    const name = (await vscode.window.showInputBox({ title: `Rename '${branch.name}'`, value: branch.name, validateInput: badName }))?.trim()
    if (name && name !== branch.name) await this.desk.run(`Rename '${branch.name}'`, repo.root, () => alone(repo.root, () => git(repo.root, ['branch', '-m', branch.name, name])))
  }

  private async remove(repo: Repo, branch: Branch): Promise<void> {
    if (!await sure(`Delete the branch '${branch.name}' of ${repo.name}?`, 'Only here: the one on the remote stays.', 'Delete')) return
    let unmerged = false
    const drop = (how: string) => this.desk.run(`Delete '${branch.name}'`, repo.root, () => alone(repo.root, () => git(repo.root, ['branch', how, branch.name])).catch((error) => {
      if (how === '-D' || !/not fully merged/.test(String(error.said ?? ''))) throw error
      unmerged = true
    }))
    await drop('-d')
    if (unmerged && await sure(`'${branch.name}' has commits found nowhere else`, 'Deleting it loses them.', 'Delete Anyway')) await drop('-D')
  }

  async update(repos: Repo[] = this.desk.repos): Promise<void> {
    await vscode.workspace.saveAll(false)
    const results = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: repos.length === 1 ? `Updating ${repos[0]!.name}` : 'Updating the project' }, async (progress) => {
      let done = 0
      return eachOf(repos, async (repo) => {
        try {
          await fetchAll(repo.root)
          const now = await look(repo.root)
          if (now.behind > 0) await pull(repo.root)
          return { repo, got: now.behind }
        } catch (error) { return { repo, got: 0, error } } finally { progress.report({ message: `${++done} of ${repos.length}` }) }
      })
    })
    await this.desk.refresh(repos.map(({ root }) => root))
    const got = results.filter((one) => one.got > 0)
    void vscode.window.showInformationMessage(got.length ? `Updated ${got.map(({ repo, got: n }) => `${repo.name} (${plural(n, 'commit')})`).join(', ')}.` : 'There was nothing new to pull.')
    for (const { repo, error } of results) if (error) this.desk.failed(`${repo.name}: not updated`, error)
  }

  /** Asked about first, with what goes where: it is the one step here that others see. */
  async push(repos: Repo[] = this.desk.repos): Promise<void> {
    const ready: { repo: Repo; target: PushTarget; commits: string[] }[] = []
    for (const { root } of repos) {
      const repo = this.desk.repo(root)
      if (!repo?.head || repo.error) continue
      const commits = await unpushed(repo)
      if (commits.length === 0 && (repo.upstream || repos.length > 1)) continue
      try { ready.push({ repo, target: await pushTarget(repo), commits }) } catch (error) { if (repos.length === 1 || commits.length > 0 && !repo.detached) this.desk.failed(`${repo.name}: not pushed`, error) }
    }
    if (ready.length === 0) { void vscode.window.showInformationMessage('There is nothing to push.'); return }
    const chosen = ready.length === 1 ? ready : await vscode.window.showQuickPick(
      ready.map((one) => ({ ...one, label: one.repo.name, description: `${one.repo.branch} → ${one.target.remote}/${one.target.branch} · ${plural(one.commits.length, 'commit')}`, detail: one.commits[0], picked: true })),
      { title: 'Push', canPickMany: true, placeHolder: 'Which repositories to push' })
    if (!chosen?.length) return
    const said = chosen.map(({ repo, target, commits }) => `${repo.name}: ${repo.branch} → ${target.remote}/${target.branch}${target.isNew ? ' (new branch)' : ''}\n${commits.slice(0, 4).map((one) => `  • ${one}`).join('\n')}${commits.length > 4 ? `\n  and ${commits.length - 4} more` : ''}`).join('\n\n')
    if (!await sure(`Push ${chosen.length === 1 ? plural(chosen[0]!.commits.length, 'commit') : plural(chosen.length, 'repository', 'repositories')}?`, said, 'Push')) return
    const pushed: string[] = []
    for (const { repo, target } of chosen) if (await this.desk.run('Push', repo.root, () => push(repo.root, target))) pushed.push(repo.name)
    if (pushed.length) void vscode.window.showInformationMessage(`Pushed ${pushed.join(', ')}.`)
  }
}

export const sure = async (message: string, detail: string, yes: string): Promise<boolean> =>
  (await vscode.window.showWarningMessage(message, { modal: true, detail }, yes)) === yes
