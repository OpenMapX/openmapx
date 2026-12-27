import { create } from "zustand";

/** Whether the browser refuses the position to the trip that this page guides. */
export const useLocationAccessStore = create<{ denied: boolean }>(() => ({ denied: false }));
