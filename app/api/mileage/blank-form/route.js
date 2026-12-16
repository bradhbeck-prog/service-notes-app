import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const runtime = "nodejs";

export async function GET() {
  const form = await readFile(join(process.cwd(), "lib/transportation-mileage-template.pdf"));
  return new Response(form, { headers: {
    "Content-Type": "application/pdf",
    "Content-Disposition": 'inline; filename="Transportation-Mileage-Log-FILLABLE.pdf"',
    "X-Content-Type-Options": "nosniff",
  } });
}
