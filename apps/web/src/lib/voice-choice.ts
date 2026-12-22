/**
 * What a person chose about voice on this device, in `localStorage`: whether their browser maker's
 * speech service may hear them (dictation) or read to them (read-aloud). Forgotten at sign-out,
 * so the next person on the browser is asked again.
 */
const KEYS = { dictation: "dispand.dictation.online", readAloud: "dispand.readAloud.online" } as const;
type Choice = keyof typeof KEYS;

export function allowsOnline(choice: Choice): boolean {
  try {
    return localStorage.getItem(KEYS[choice]) === "yes";
  } catch {
    return false;
  }
}

export function setOnline(choice: Choice, allowed: boolean) {
  try {
    if (allowed) localStorage.setItem(KEYS[choice], "yes");
    else localStorage.removeItem(KEYS[choice]);
  } catch {
    // Without storage the question comes back next time.
  }
}

export function forgetVoiceChoices() {
  for (const choice of Object.keys(KEYS) as Choice[]) setOnline(choice, false);
}
