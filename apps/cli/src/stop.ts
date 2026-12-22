/** A stop the person can act on: its message is printed, and the command exits with 1. */
export class Stop extends Error {
  override name = "Stop";
}
