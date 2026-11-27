import { createContext } from "react";

export type PreparedTerminalCommand = { id: string; text: string; origin: HTMLElement | null };
export type PrepareTerminalCode = (text: string, runId: string | undefined, origin: HTMLElement) => string | undefined;

/** Preparation only. The terminal still owns its explicit paste confirmation. */
export const PrepareTerminalCommand = createContext<PrepareTerminalCode | undefined>(undefined);
