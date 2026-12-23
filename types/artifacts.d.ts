/** One result of a task card, as the server derives it from the records of the card. */
export interface CardArtifact {
  /** The same for the same result of the same card. */
  id: string;
  kind: 'file' | 'preview' | 'commit' | 'document' | 'tracker';
  /** Null when the record holds no name: the client names it by `kind` and `role`. */
  label: string | null;
  /** What a document is. */
  role: 'result' | 'review' | null;
  cardId: string;
  /** The run that made it. */
  runId: string | null;
  revision: string | null;
  /** Bytes. */
  size: number | null;
  /** Milliseconds. */
  at: number | null;
  /** Only this Mac, people with access, or anyone with the link; null for a commit, whose remotes the card does not name. */
  access: 'local' | 'people' | 'link' | null;
  /** It goes with the worktree. */
  temporary: boolean;
  /** The file is gone. */
  missing: boolean;
  /** A later delivery of the card replaced it. */
  earlier: boolean;
  /** The remote address. */
  link: string | null;
}

/** Where the file of an entry is. It stays on the server. */
export interface ArtifactFileSource {
  dir: string;
  path: string;
  sha256: string | null;
}

export interface IndexedArtifact extends CardArtifact {
  file?: ArtifactFileSource;
}

export interface ListedArtifact extends CardArtifact {
  cardTitle: string;
  projectId: string | null;
  /** The card at the top of the task. */
  taskId: string;
  taskTitle: string;
  taskNumber: string | null;
}
