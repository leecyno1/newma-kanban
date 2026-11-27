/** Only temporary read failures may keep an already displayed snapshot. */
export function temporaryReadFailure(reason: unknown) {
  const status = reason && typeof reason === "object" && "status" in reason ? reason.status : undefined;
  return typeof status !== "number" || status >= 500 || status === 408 || status === 429;
}
