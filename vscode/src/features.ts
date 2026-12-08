import { aiSearch } from './aiSearch'
import { claudeConfig } from './claudeConfig'
import type { MakeFeature } from './feature'
import { remote } from './remote'
import { scenarios } from './scenario'
import { statistics } from './stats'
import { voice } from './voice'

/** Everything the host has beside the conversations themselves. */
export const FEATURES: MakeFeature[] = [claudeConfig, aiSearch, statistics, voice, remote, scenarios]
