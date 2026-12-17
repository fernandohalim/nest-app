import {
  FunctionsFetchError,
  FunctionsHttpError,
} from "@supabase/supabase-js";

type ScanErrorMessage = { title: string; message: string };

const FAILED: ScanErrorMessage = {
  title: "scan failed ❌",
  message:
    "something went wrong while reading your receipt. try again, or add the bill by hand.",
};

// keys match the `code` sent by supabase/functions/scan-receipt
const MESSAGES: Record<string, ScanErrorMessage> = {
  busy: {
    title: "scanner's busy 😵‍💫",
    message:
      "too many people are scanning right now. your photo is fine — give it a minute and try again, or add the bill by hand.",
  },
  daily_limit: {
    title: "out of scans today 😴",
    message:
      "nest has used up its free scans for today. try again tomorrow, or add the bill by hand for now.",
  },
  unreadable: {
    title: "couldn't read that 🔍",
    message:
      "we couldn't find a receipt in that photo. try again with good light and the whole receipt in frame.",
  },
};

const OFFLINE: ScanErrorMessage = {
  title: "no connection 📡",
  message: "we couldn't reach the scanner. check your internet and try again.",
};

// turns whatever the scan threw into something we can show the user
export const getScanErrorMessage = async (
  error: unknown,
): Promise<ScanErrorMessage> => {
  if (error instanceof FunctionsFetchError) return OFFLINE;
  if (error instanceof FunctionsHttpError) {
    // supabase-js hides the response body in `context` on non-2xx replies
    const body = await (error.context as Response).json().catch(() => null);
    return MESSAGES[body?.code] ?? FAILED;
  }
  return FAILED;
};
