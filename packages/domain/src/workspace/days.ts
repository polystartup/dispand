import { z } from "zod";

/** Days kept: 1 to 3650 (ten years). In a module of its own: an archive's checks read it, and what sets it (`organization.ts`) starts an export. */
export const Days = z.number().int().min(1).max(3650);
