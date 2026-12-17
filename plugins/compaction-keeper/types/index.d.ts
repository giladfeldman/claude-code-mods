// compaction-keeper's plugin state: where this session's compaction cycle stands.

export type CompactionKeeperCycle = {
  /** Whether the size notice has fired since the last compaction. */
  noticeFired: boolean
  /** Compactions seen in this session (main conversation, ones that stood). */
  compactions: number
}

declare module 'claude-code' {
  interface PluginState {
    'compaction-keeper': {
      cycle: CompactionKeeperCycle
    }
  }
}
