import { create } from "zustand";

export type FileSaveProblem = "cancelled" | "busy" | "failed" | "tooLarge" | "unsupported";

interface FileSaveState {
  /** Why the last file was not saved. */
  problem: FileSaveProblem | null;
  /** A file that needs another tap. `answer` runs within that tap. */
  question: { name: string; answer: (save: boolean) => void } | null;
}

/** What the phone app has to tell or ask about a file it saves. */
export const useFileSaveStore = create<FileSaveState>(() => ({ problem: null, question: null }));

export function answerFileSave(save: boolean): void {
  const { question } = useFileSaveStore.getState();
  useFileSaveStore.setState({ question: null });
  question?.answer(save);
}

let session = new AbortController();

/**
 * Aborts when the session ends that asks for a file now. Take it before you
 * load the file, so that the next account is not offered it.
 */
export const fileSaveSignal = (): AbortSignal => session.signal;

export function dropFileSaves(): void {
  session.abort();
  session = new AbortController();
  answerFileSave(false);
  useFileSaveStore.setState({ problem: null });
}
