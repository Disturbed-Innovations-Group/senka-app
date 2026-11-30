/**
 * Serves the two sides of a proposed change to the editor's diff viewer.
 *
 * A proposal is not written anywhere before it is accepted, so neither side
 * exists as a file. A virtual document provider is how the editor shows a diff
 * for content that has no path yet -- and it means a rejected proposal leaves no
 * trace on disk at all.
 */

import * as vscode from 'vscode';

/**
 * The URI scheme held diffs are served under.
 *
 * Named for the system rather than for what it used to be called. It is
 * internal to this extension: registered and resolved in the same process,
 * so nothing outside holds a stale URI. A held diff open across the rename
 * simply closes.
 */
export const SENKA_SCHEME = 'senka-proposal';

export class ProposalProvider implements vscode.TextDocumentContentProvider {
  private readonly held = new Map<string, { before: string; after: string }>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;

  set(id: string, before: string, after: string): void {
    this.held.set(id, { before, after });
    // Fire for both sides: if the same id is reviewed twice, a stale document
    // would otherwise keep showing the first version.
    this.changed.fire(vscode.Uri.parse(`${SENKA_SCHEME}:${id}/before`));
    this.changed.fire(vscode.Uri.parse(`${SENKA_SCHEME}:${id}/after`));
  }

  clear(id: string): void {
    this.held.delete(id);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    // uri.path is `<id>/<side>/<original path>`; the trailing path is carried
    // only so the diff tab shows a sensible title and gets syntax highlighting.
    const [id, side] = uri.path.split('/');
    if (id === undefined || side === undefined) return '';
    const entry = this.held.get(id);
    if (entry === undefined) {
      return '// This proposal is no longer held by the daemon.\n';
    }
    return side === 'before' ? entry.before : entry.after;
  }
}
