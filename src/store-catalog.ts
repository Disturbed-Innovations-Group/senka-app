import type { PlaybookParameter } from './playbooks.ts';

export interface StoreEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly brief: string;
  readonly parameters?: readonly PlaybookParameter[];
  readonly version: string;
}

/** Public, offline templates. No team sync, machine configuration, or automatic runs. */
export const STORE_CATALOG: readonly StoreEntry[] = [
  {
    id: 'weekly-repo-review', name: 'Weekly repository review', version: '1.0.0',
    description: 'Review recent changes and identify risks and follow-up work.',
    brief: 'Review the selected repository over {{period}}. Summarize changes, identify risks with file evidence, and suggest prioritized follow-up work. Produce a report without changing files.',
    parameters: [{ key: 'period', inputType: 'string', requirement: 'optional', description: 'Time period to review', default: 'the last seven days' }],
  },
  {
    id: 'bug-triage', name: 'Bug triage', version: '1.0.0',
    description: 'Turn a bug report into a reproduction and investigation plan.',
    brief: 'Investigate this symptom: {{symptom}}. Separate observations from hypotheses, identify likely affected code, and propose reproduction steps and a focused fix plan. Do not implement the fix yet.',
    parameters: [{ key: 'symptom', inputType: 'string', requirement: 'required', description: 'Observed behavior and expected behavior' }],
  },
  {
    id: 'release-notes', name: 'Release notes draft', version: '1.0.0',
    description: 'Draft user-facing release notes from a chosen change range.',
    brief: 'Draft release notes for {{range}} in the selected repository. Group user-visible improvements and fixes, flag breaking changes, and cite supporting commits. Do not publish or deploy.',
    parameters: [{ key: 'range', inputType: 'string', requirement: 'required', description: 'Release tags or commit range' }],
  },
  {
    id: 'meeting-follow-up', name: 'Meeting notes follow-up', version: '1.0.0',
    description: 'Extract decisions, action items, and open questions from supplied notes.',
    brief: 'Read the meeting notes supplied in this run. Summarize decisions and list action items with owners and deadlines only where the notes specify them. Mark missing details and open questions. Draft a follow-up message without sending it.',
  },
  {
    id: 'documentation-review', name: 'Documentation review', version: '1.0.0',
    description: 'Check documentation against the current implementation.',
    brief: 'Review the selected repository documentation against its implementation. Identify stale instructions, missing setup steps, and unclear examples with file evidence. Propose concise corrections without editing files.',
  },
];
