/** 128 random bits in hex. `crypto.randomUUID` would do, but a browser only has it over HTTPS and on localhost. */
export const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
