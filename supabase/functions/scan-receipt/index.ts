// source of the live "scan-receipt" supabase edge function. editing this file
// does nothing by itself — it has to be deployed to supabase.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

// tried in order. each model has its own free quota and its own outages, so
// when one is busy or used up the next one usually still works.
// the best one gets a second go at the end, since busy spikes are often brief.
const MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
];

const MODEL_TIMEOUT_MS = 25_000;

// the app maps these to friendly messages in lib/scan-error.ts
type ErrorCode = "busy" | "daily_limit" | "unreadable" | "failed";

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
    status,
  });

const fail = (code: ErrorCode, status: number) =>
  json({ error: "failed to parse receipt", code }, status);

const buildPrompt = (currentTime: string) => `
      you are an expert receipt parser. extract structured data from this receipt.

      current context time: ${currentTime}
      (this is a local wall-clock timestamp without timezone. use it as a fallback only.)

      return STRICTLY a JSON object with this exact shape:
      {
        "merchantName": string,
        "date": string,
        "category": string,
        "totalAmount": number,
        "items": [{ "name": string, "price": number }, ...]
      }

      ## field rules

      ### merchantName
      the store or vendor name from the receipt header. lowercase. if not visible, use "unknown".

      ### date
      the date AND time of the transaction as an ISO 8601 string WITHOUT a timezone
      suffix. format: "YYYY-MM-DDTHH:mm:ss" (e.g. "2026-03-31T12:26:00").
      - do NOT append "Z" or any timezone offset.
      - if the receipt shows date but no time, use "12:00:00" for the time.
      - if the receipt has neither date nor time visible, use the "current context time" above verbatim.

      ### category
      must be EXACTLY one of these strings (lowercase, exact spelling, no variations):
      "food & bev", "shopping", "transportation", "hotel", "flights", "activities", "other"
      do not invent close variants like "food and beverage" or "transport". if unsure, use "other".

      ### totalAmount
      the FINAL amount paid as a plain number (no currency symbols, no thousand
      separators, no quotes). this is the bottom-line total after all taxes,
      service charges, tips, and discounts.
      example: 88000 (not "88,000" or "Rp 88.000" or 88000.0)

      ### items
      an array of objects. each item is a single line item from the receipt.

      CRITICAL price rules:
      - "price" is the NET LINE TOTAL for that row — meaning (price per unit ×
        quantity) MINUS any discount line that's directly tied to that specific
        item.
      - discount lines are "tied" to an item when they appear immediately below
        the item, are visually indented, or reference the item by name (e.g.
        "PROMO BEEF BRATWURS" right under "BEEF BRATWURST SOSIS").
      - examples:
          "BREAD 2 x 10,000 = 20,000"           → price: 20000  (no discount)
          "SOSIS  2 por @ 12,000   24,000"
          "  PROMO SOSIS           -2,000"      → price: 22000  (24000 - 2000)
          "DRUMSTICK 3 por @ 12,000  36,000"
          "  PROMO DRUMSTICK        -4,000"     → price: 32000  (36000 - 4000)
      - if the same discount line appears restated later in a totals/summary
        section (some receipts list item discounts both inline AND in a summary),
        do NOT subtract it twice. only subtract it once, where it's tied inline.
      - prices must be finite numbers. never use null, strings, or "N/A". if you
        can't read a price reliably, omit the entire item rather than guessing.

      CRITICAL name rules:
      - if the item has a quantity > 1, append " x{quantity}" to the name
        (e.g. "beef bratwurst sosis x2").
      - if you subtracted a tied discount from the line total, append " (disc)"
        to the name AFTER the quantity. ordering: name → quantity → "(disc)"
        (e.g. "beef bratwurst sosis x2 (disc)").
      - if no discount was tied to the item, do NOT append "(disc)".

      CRITICAL exclusions — these must NOT appear as items:
      - global / store-wide discounts (e.g. "10% OFF EVERYTHING", member discounts
        applied to the whole bill, loyalty point redemptions)
      - taxes, VAT, GST, service charges, tips, gratuity
      - delivery fees, packaging fees, rounding adjustments
      - subtotals, totals, change due, payment method lines
      - summary restatements of item-tied discounts you've already applied inline
      - "total savings" / "you saved" lines — these are summaries, not items

      these all flow into totalAmount but never into the items array.

      ## general rules
      - all string values lowercase
      - output RAW JSON only — no markdown fences, no commentary, no preamble
      - if the image is unreadable or not a receipt, return:
        { "merchantName": "unknown", "date": "${currentTime}", "category": "other", "totalAmount": 0, "items": [] }

      ## example output
      {
        "merchantName": "ikea",
        "date": "2026-03-31T12:26:00",
        "category": "food & bev",
        "totalAmount": 88000,
        "items": [
          { "name": "beef bratwurst sosis x2 (disc)", "price": 22000 },
          { "name": "chicken cheesy bites x3 (disc)", "price": 12000 },
          { "name": "roti goreng daging", "price": 10000 }
        ]
      }
  `;

type ModelResult =
  | { ok: true; data: { items: unknown[]; totalAmount?: number } }
  | { ok: false; code: "busy" | "daily_limit" | "failed" };

const askModel = async (
  model: string,
  requestBody: string,
): Promise<ModelResult> => {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": Deno.env.get("GEMINI_API_KEY") || "",
        },
        body: requestBody,
        signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
      },
    );

    if (!res.ok) {
      const detail = await res.text();
      console.error(`${model} returned ${res.status}:`, detail.slice(0, 1000));
      if (res.status === 429) {
        // google names the exhausted quota, e.g. "...PerDayPerProjectPerModel"
        return {
          ok: false,
          code: detail.includes("PerDay") ? "daily_limit" : "busy",
        };
      }
      return { ok: false, code: res.status >= 500 ? "busy" : "failed" };
    }

    const body = await res.json();
    const parts: { text?: string; thought?: boolean }[] =
      body.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((p) => !p.thought)
      .map((p) => p.text ?? "")
      .join("");
    const data = JSON.parse(text.replace(/```(?:json)?/g, "").trim());
    if (!Array.isArray(data?.items)) throw new Error("no items array");
    return { ok: true, data };
  } catch (error) {
    console.error(`${model} failed:`, error);
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return { ok: false, code: timedOut ? "busy" : "failed" };
  }
};

Deno.serve(async (req: Request) => {
  // handle cors preflight request from the browser/app
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const { imageBase64, mimeType, clientLocalTime } = await req.json();
    if (!imageBase64) return fail("unreadable", 400);

    const currentTime = clientLocalTime || new Date().toISOString().slice(0, 19);
    const requestBody = JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { text: buildPrompt(currentTime) },
            {
              inlineData: {
                data: imageBase64,
                mimeType: mimeType || "image/jpeg",
              },
            },
          ],
        },
      ],
      generationConfig: { responseMimeType: "application/json" },
    });

    const codes: ErrorCode[] = [];
    for (const model of MODELS) {
      const result = await askModel(model, requestBody);
      if (result.ok) {
        const { items, totalAmount } = result.data;
        // the prompt's "unreadable or not a receipt" answer
        if (items.length === 0 && !totalAmount) return fail("unreadable", 422);
        console.log(`scanned with ${model}`);
        return json(result.data, 200);
      }
      codes.push(result.code);
    }

    // one busy model is enough to make retrying soon worthwhile
    if (codes.includes("busy")) return fail("busy", 503);
    if (codes.includes("daily_limit")) return fail("daily_limit", 429);
    return fail("failed", 502);
  } catch (error) {
    console.error("scan failed:", error);
    return fail("failed", 500);
  }
});
