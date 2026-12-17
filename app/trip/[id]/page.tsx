"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { useParams, useRouter } from "next/navigation";
import { useTripStore } from "@/store/useTripStore";
import { useAlertStore } from "@/store/useAlertStore";
import { v4 as uuidv4 } from "uuid";
import ExpenseForm from "@/components/expense-form";
import {
  calculateRawDebts,
  calculateSettlements,
  getSharePaid,
} from "@/lib/settlements";
import {
  getEqualSplitWeights,
  getTotalWeight,
  isWeightedSplit,
} from "@/lib/split";
import { Expense, ExpenseItem } from "@/lib/types";
import { getScanErrorMessage } from "@/lib/scan-error";
import { supabase } from "@/lib/supabase";
import CustomSelect from "@/components/custom-select";
import CameraScanner from "@/components/camera-scanner";
import MemberModal from "@/components/member-modal";
import TripSettingsModal from "@/components/trip-settings-modal";
import SettlementModal from "@/components/settlement-modal";
import LoadingState from "@/components/loading-state";
import ScanningOverlay, { ScanStage } from "@/components/scanning-overlay";
import {
  formatMoney,
  formatNumberInput,
  getCurrencySymbol,
  isAmountEqual,
  isZeroDecimalCurrency,
  parseFormattedNumber,
} from "@/lib/format";
import { formatDisplayDateTime, timeAgo } from "@/lib/datetime";
import { getRetention, RETENTION_RULE } from "@/lib/retention";
import { getAvatarColor, getInitials } from "@/lib/avatars";
import { useHeld, usePresence } from "@/lib/use-presence";
import { useSheetDismiss } from "@/lib/use-sheet-dismiss";
import SheetHandle from "@/components/sheet-handle";
import { useCountUp } from "@/lib/use-count-up";
import { useFreshKeys } from "@/lib/use-fresh-keys";
import { toBlob } from "html-to-image";
import twemoji from "@twemoji/api";
import Emoji from "@/components/emoji";
import { CATEGORY_EMOJI } from "@/components/home-list";

export { getCurrencySymbol };

// 2x of the fixed 720x900 frame — 1440x1800 out. matches the receipt card.
const SHARE_PIXEL_RATIO = 2;

export default function TripDetail() {
  const params = useParams();
  const router = useRouter();
  const tripId = params.id as string;
  const shareCardRef = useRef<HTMLDivElement>(null);
  const [isSharing, setIsSharing] = useState(false);

  // dev-only: /trip/[id]?snapshot pulls the off-screen export frame on screen
  // (scaled to fit, 4:5 kept) so the share image can be designed live
  const [snapshotPreviewZoom, setSnapshotPreviewZoom] = useState<number | null>(
    null,
  );
  useEffect(() => {
    if (process.env.NODE_ENV !== "development") return;
    if (!new URLSearchParams(window.location.search).has("snapshot")) return;
    const fit = () =>
      setSnapshotPreviewZoom(
        Math.min(
          1,
          (window.innerWidth - 32) / 720,
          (window.innerHeight - 32) / 900,
        ),
      );
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);

  const showAlert = useAlertStore((s) => s.showAlert);
  const showConfirm = useAlertStore((s) => s.showConfirm);

  const user = useTripStore((s) => s.user);
  const trips = useTripStore((s) => s.trips);
  const addExpense = useTripStore((s) => s.addExpense);
  const updateExpense = useTripStore((s) => s.updateExpense);
  const deleteExpense = useTripStore((s) => s.deleteExpense);
  const markSharePaid = useTripStore((s) => s.markSharePaid);
  const unmarkSharePaid = useTripStore((s) => s.unmarkSharePaid);
  const recordPayment = useTripStore((s) => s.recordPayment);
  const deletePayment = useTripStore((s) => s.deletePayment);
  const fetchTrip = useTripStore((s) => s.fetchTrip);
  const subscribeToTrip = useTripStore((s) => s.subscribeToTrip);
  const toggleCollaborative = useTripStore((s) => s.toggleCollaborative);
  const setTripKept = useTripStore((s) => s.setTripKept);
  const isLoading = useTripStore((s) => s.isLoading);
  const isSyncing = useTripStore((s) => s.isSyncing);

  const trip = trips.find((t) => t.id === tripId);
  // 3.1: trips not kept auto-delete 7 days after their last activity
  const retention = getRetention(trip?.updatedAt || trip?.createdAt);
  const isKept = Boolean(trip?.is_kept);
  const isExpiringSoon = !isKept && retention.isUrgent;

  const currencyCode = trip?.currency || "IDR";
  const currencySymbol = getCurrencySymbol(currencyCode);

  const isOwner = Boolean(
    user?.id && trip?.owner_id && user.id === trip.owner_id,
  );
  const canEdit = isOwner || (trip?.is_collaborative ?? false);

  useEffect(() => {
    fetchTrip(tripId);
    const unsubscribe = subscribeToTrip(tripId);
    return () => unsubscribe();
  }, [tripId, fetchTrip, subscribeToTrip]);

  useEffect(() => {
    if (!trip) return;
    const params = new URLSearchParams(window.location.search);
    const targetExpenseId = params.get("openExpense");
    if (!targetExpenseId) return;

    const expense = trip.expenses.find((e) => e.id === targetExpenseId);
    if (expense && canEdit) {
      setEditingExpense(expense);
      setIsAddingExpense(true);
      // clean the URL so a refresh doesn't re-open the modal
      const url = new URL(window.location.href);
      url.searchParams.delete("openExpense");
      router.replace(`/trip/${tripId}`, { scroll: false });
    }
  }, [trip, canEdit, router, tripId]);

  const getMemberName = (id: string) =>
    trip?.members.find((m) => m.id === id)?.name || "unknown";

  // Modal States
  const [isMemberModalOpen, setIsMemberModalOpen] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showSettlementModal, setShowSettlementModal] = useState(false);

  // Expense States
  const [isAddingExpense, setIsAddingExpense] = useState(false);
  const [editingExpense, setEditingExpense] = useState<Expense | undefined>(
    undefined,
  );
  // id of the scanned draft whose category came from the scanner
  const [autoCategoryId, setAutoCategoryId] = useState<string | null>(null);
  const [expandedExpenseId, setExpandedExpenseId] = useState<string | null>(
    null,
  );

  // 🔥 finding #3: which expense's payer breakdown sheet is open
  const [payerBreakdownExpense, setPayerBreakdownExpense] =
    useState<Expense | null>(null);

  // Scanner States
  const [showScanner, setShowScanner] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [scanStage, setScanStage] = useState<ScanStage>("idle");

  // UI Toggles
  const [showLedger, setShowLedger] = useState(false);
  type SortOption = "newest" | "oldest" | "amount_high" | "amount_low";
  const [sortBy, setSortBy] = useState<SortOption>("newest");
  const [filterCategory, setFilterCategory] = useState<string>("all");
  const [expandedLedgerMemberId, setExpandedLedgerMemberId] = useState<
    string | null
  >(null);
  const [settledRevealed, setSettledRevealed] = useState<Set<string>>(
    new Set(),
  );
  const [expandedLedgerItemKey, setExpandedLedgerItemKey] = useState<
    string | null
  >(null);
  const [isLinked, setIsLinked] = useState(false);

  const processedExpenses = useMemo(
    () =>
      (trip?.expenses || [])
        .filter(
          (exp) => filterCategory === "all" || exp.category === filterCategory,
        )
        .sort((a, b) => {
          if (sortBy === "newest")
            return (
              new Date(b.expenseDate).getTime() -
              new Date(a.expenseDate).getTime()
            );
          if (sortBy === "oldest")
            return (
              new Date(a.expenseDate).getTime() -
              new Date(b.expenseDate).getTime()
            );
          if (sortBy === "amount_high") return b.totalAmount - a.totalAmount;
          if (sortBy === "amount_low") return a.totalAmount - b.totalAmount;
          return 0;
        }),
    [trip?.expenses, filterCategory, sortBy],
  );

  // 3.2: day-grouped feed when sorted by date; amount sorts stay one flat list
  const expenseGroups = useMemo(() => {
    if (sortBy !== "newest" && sortBy !== "oldest") {
      return [{ key: "all", label: "", total: 0, items: processedExpenses }];
    }
    const today = new Date();
    const yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);
    const dayKey = (d: Date) =>
      `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const groups: {
      key: string;
      label: string;
      total: number;
      items: Expense[];
    }[] = [];
    processedExpenses.forEach((exp) => {
      const d = new Date(exp.expenseDate.replace(" ", "T"));
      const key = Number.isNaN(d.getTime()) ? "unknown" : dayKey(d);
      let group = groups.find((g) => g.key === key);
      if (!group) {
        const label =
          key === "unknown"
            ? "no date"
            : key === dayKey(today)
              ? "today"
              : key === dayKey(yesterday)
                ? "yesterday"
                : d
                    .toLocaleDateString(undefined, {
                      weekday: "short",
                      month: "short",
                      day: "numeric",
                      ...(d.getFullYear() !== today.getFullYear()
                        ? { year: "numeric" as const }
                        : {}),
                    })
                    .toLowerCase();
        group = { key, label, total: 0, items: [] };
        groups.push(group);
      }
      group.items.push(exp);
      group.total += exp.totalAmount;
    });
    return groups;
  }, [processedExpenses, sortBy]);

  const sheetExpense = expandedExpenseId
    ? trip?.expenses.find((e) => e.id === expandedExpenseId)
    : undefined;

  // exit animations: keep each overlay (and what it showed) around while it
  // animates out — see lib/use-presence.ts
  const sheetPresence = usePresence(Boolean(sheetExpense));
  const shownSheetExpense = useHeld(sheetExpense, Boolean(sheetExpense));
  const payerPresence = usePresence(Boolean(payerBreakdownExpense));
  const shownPayerExpense = useHeld(
    payerBreakdownExpense,
    Boolean(payerBreakdownExpense),
  );
  const formPresence = usePresence(isAddingExpense);
  const shownEditingExpense = useHeld(editingExpense, isAddingExpense);
  const expenseSheetRef = useSheetDismiss(() => setExpandedExpenseId(null));
  const payerSheetRef = useSheetDismiss(() => setPayerBreakdownExpense(null));
  const formSheetRef = useSheetDismiss(
    () => {
      setIsAddingExpense(false);
      setEditingExpense(undefined);
    },
    { gripOnly: true },
  );

  const usedCategories = useMemo(
    () =>
      Array.from(
        new Set((trip?.expenses || []).map((e) => e.category || "other")),
      ),
    [trip?.expenses],
  );

  useEffect(() => {
    if (!user || !trip || isOwner) return;
    const checkLink = async () => {
      const { data } = await supabase
        .from("user_trips")
        .select("*")
        .eq("user_id", user.id)
        .eq("trip_id", tripId)
        .single();
      if (data) setIsLinked(true);
    };
    checkLink();
  }, [user, trip, tripId, isOwner]);

  const handleToggleBookmark = async () => {
    if (!user) return router.push("/login");
    if (isLinked) {
      await supabase
        .from("user_trips")
        .delete()
        .match({ user_id: user.id, trip_id: tripId });
      setIsLinked(false);
      showAlert("removed from your dashboard.", "unlinked 🔗", "success");
    } else {
      await supabase
        .from("user_trips")
        .insert({ user_id: user.id, trip_id: tripId });
      setIsLinked(true);
      showAlert(
        "saved to your dashboard! you can now access it easily.",
        "linked ✨",
        "success",
      );
    }
  };

  const handleShare = async () => {
    if (!trip) return;
    const url = window.location.href;
    const shareTitle = `nest: ${trip.name}`;
    const shareText = `check out our trip titled: ${trip.name} 🎒`;

    try {
      setIsSharing(true);
      await new Promise((resolve) => setTimeout(resolve, 100));

      let fileToShare: File | null = null;

      if (shareCardRef.current) {
        twemoji.parse(shareCardRef.current, {
          callback: (icon: string) => `/emoji/${icon}.svg`,
        });
        await new Promise((resolve) => setTimeout(resolve, 400));
        const blob = await toBlob(shareCardRef.current, {
          cacheBust: true,
          pixelRatio: SHARE_PIXEL_RATIO,
          backgroundColor: "#fdfbf7",
        });

        if (blob) {
          fileToShare = new File(
            [blob],
            `nest-trip-${trip.name.replace(/\s+/g, "-").toLowerCase()}.png`,
            { type: "image/png" },
          );
        }
      }

      const shareData: ShareData = {
        title: shareTitle,
        text: shareText,
        url: url,
      };

      if (
        fileToShare &&
        navigator.canShare &&
        navigator.canShare({ files: [fileToShare] })
      ) {
        shareData.files = [fileToShare];
      }

      if (navigator.share) {
        await navigator.share(shareData);
      } else {
        throw new Error("web share not supported");
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        navigator.clipboard.writeText(url);
        showAlert("link copied! send it to the group 📱", "copied! 🔗", "success");
      }
    } finally {
      setIsSharing(false);
    }
  };

  const handleSmartBack = () => {
    if (typeof window !== "undefined") {
      if (document.referrer.includes(window.location.host)) {
        router.back();
      } else {
        router.push("/");
      }
    }
  };

  const handleSaveExpense = async (expense: Expense) => {
    const exists = trip?.expenses.some((e) => e.id === expense.id);
    if (exists) {
      await updateExpense(tripId, expense.id, expense);
    } else {
      await addExpense(tripId, expense);
    }
    setIsAddingExpense(false);
    setEditingExpense(undefined);
  };

  // 🔥 U5 follow-through: severity is explicit, not inferred from title.
  const handleDeleteExpense = (expenseId: string) => {
    // payments marked against this bill really happened, so they stay — say
    // so up front, since they'll come back as money owed back
    const billPayments = (trip?.payments ?? []).filter(
      (p) => p.expenseId === expenseId,
    );
    const nameOf = (id: string) =>
      trip?.members.find((m) => m.id === id)?.name || "someone";
    const paidNote =
      billPayments.length > 0
        ? ` ${Array.from(new Set(billPayments.map((p) => nameOf(p.from)))).join(" & ")} already paid for this one — that payment stays, so it'll show up in who pays who as money owed back.`
        : "";
    showConfirm(
      `delete this expense permanently? it will recalculate everything.${paidNote}`,
      () => {
        deleteExpense(tripId, expenseId);
        setExpandedExpenseId(null);
      },
      {
        title: "delete expense? 🗑️",
        confirmText: "yes, delete it",
        severity: "destructive",
      },
    );
  };

  const fileToBase64 = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.readAsDataURL(file);
      reader.onload = () => resolve((reader.result as string).split(",")[1]);
      reader.onerror = (error) => reject(error);
    });
  };

  // 🔥 L5 helper: validate the Gemini response shape before trusting it.
  // The edge function returns { items: [{name, price}, ...], totalAmount?, ... }
  // but if the model hallucinates or the function errors mid-stream we could
  // get partial / malformed data. Treating it as untrusted input.
  type ScanResponse = {
    items: Array<{ name: string; price: number }>;
    totalAmount?: number;
    merchantName?: string;
    date?: string;
    category?: string;
  };

  const isValidScanResponse = (data: unknown): data is ScanResponse => {
    if (!data || typeof data !== "object") return false;
    const d = data as Record<string, unknown>;
    if (!Array.isArray(d.items)) return false;
    for (const item of d.items) {
      if (!item || typeof item !== "object") return false;
      const it = item as Record<string, unknown>;
      if (typeof it.name !== "string") return false;
      if (typeof it.price !== "number" || !isFinite(it.price)) return false;
    }
    return true;
  };

  const processReceiptFile = async (file: File) => {
    setScanStage("uploading");

    try {
      const base64Data = await fileToBase64(file);
      setScanStage("reading");

      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const clientLocalTime = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

      const { data, error } = await supabase.functions.invoke("scan-receipt", {
        body: { imageBase64: base64Data, mimeType: file.type, clientLocalTime },
      });

      if (error) throw error;

      // 🔥 L5: validate before consuming
      if (!isValidScanResponse(data)) {
        throw new Error("invalid scan response shape");
      }

      setScanStage("extracting");

      const formattedItems: ExpenseItem[] = data.items.map((item) => ({
        id: uuidv4(),
        name: item.name,
        price: item.price,
        assignedTo: [],
      }));

      const totalScannedAmount =
        data.totalAmount ??
        formattedItems.reduce((sum, item) => sum + item.price, 0);

      const scannedExpense: Expense = {
        id: uuidv4(),
        title: data.merchantName
          ? `📝 ${data.merchantName}`
          : "📝 scanned receipt",
        totalAmount: totalScannedAmount,
        paidBy: { [user!.id]: totalScannedAmount },
        owedBy: {},
        splitType: "exact",
        items: formattedItems,
        expenseDate: data.date || new Date().toISOString(),
        createdAt: new Date().toISOString(),
        category: data.category || "food & bev",
      };

      setAutoCategoryId(data.category ? scannedExpense.id : null);
      setEditingExpense(scannedExpense);
      setIsAddingExpense(true);
    } catch (err) {
      const { title, message } = await getScanErrorMessage(err);
      showAlert(message, title, "error");
    } finally {
      setScanStage("idle");
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await processReceiptFile(file);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const settlements = useMemo(
    () => (trip ? calculateSettlements(trip) : []),
    [trip],
  );
  const rawDebts = useMemo(() => (trip ? calculateRawDebts(trip) : []), [trip]);

  // 3.2 before/after toggle: the outgoing rows fold away first ("out"), then
  // the other view staggers in while the payment counter ticks to its count.
  const [pickedSettleView, setSettleView] = useState<"before" | "after">(
    "after",
  );
  const [settlePhase, setSettlePhase] = useState<"idle" | "out">("idle");
  const switchSettleView = (next: "before" | "after") => {
    if (next === settleView || settlePhase === "out") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setSettleView(next);
      return;
    }
    setSettlePhase("out");
    window.setTimeout(() => {
      setSettleView(next);
      setSettlePhase("idle");
    }, 240);
  };

  // 3.5 mark paid on a who-pays-who row: opens an inline amount (prefilled
  // with the full transfer, editable for a partial payment)
  const [payingKey, setPayingKey] = useState<string | null>(null);
  const [payAmount, setPayAmount] = useState("");
  const payments = useMemo(
    () =>
      [...(trip?.payments ?? [])].sort(
        (a, b) => new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime(),
      ),
    [trip?.payments],
  );
  const paymentsTotal = payments.reduce((sum, p) => sum + p.amount, 0);
  // once anyone has paid, the per-bill "before" view stops adding up (it
  // can't net a payment made to someone else), so it's simplified-only
  const settleView = payments.length > 0 ? "after" : pickedSettleView;
  const freshPaymentIds = useFreshKeys(
    payments.map((p) => p.id),
    Boolean(trip),
  );
  // how far someone who still owes has got: what they've paid (net of
  // anything paid back to them) out of what the bills say they owe overall.
  // the who-pays-who amounts are "total − paid so far".
  // trip-wide progress for the bar: paid back vs still to go
  const outstandingTotal = settlements.reduce((sum, s) => sum + s.amount, 0);
  const settledPct =
    paymentsTotal + outstandingTotal > 0
      ? Math.round((paymentsTotal / (paymentsTotal + outstandingTotal)) * 100)
      : 0;
  const debtProgress = (memberId: string) => {
    const paidSoFar = payments.reduce(
      (sum, p) =>
        sum +
        (p.from === memberId ? p.amount : 0) -
        (p.to === memberId ? p.amount : 0),
      0,
    );
    const left = settlements
      .filter((s) => s.from.id === memberId)
      .reduce((sum, s) => sum + s.amount, 0);
    // bills they share in that were added after their last payment — the
    // usual reason someone who already paid shows up owing again
    const lastPaidAt = payments.find((p) => p.from === memberId)?.paidAt;
    const billsSince = lastPaidAt
      ? (trip?.expenses ?? []).filter(
          (e) =>
            new Date(e.createdAt).getTime() >
              new Date(lastPaidAt).getTime() &&
            (e.owedBy[memberId] || 0) > 0 &&
            !e.paidBy[memberId],
        ).length
      : 0;
    return { paidSoFar, total: left + paidSoFar, billsSince };
  };
  const openPay = (key: string, amount: number) => {
    setPayingKey(key);
    setPayAmount(
      formatNumberInput(
        isZeroDecimalCurrency(currencyCode)
          ? Math.round(amount)
          : Math.round(amount * 100) / 100,
      ),
    );
  };
  const confirmPay = (fromId: string, toId: string, suggested: number) => {
    const typed = parseFormattedNumber(payAmount);
    // the box shows the transfer rounded for display; confirming it unchanged
    // records the exact figure so no fraction is left owing either way
    const amount = isAmountEqual(typed, suggested, currencyCode)
      ? suggested
      : typed;
    if (amount > 0) recordPayment(tripId, { from: fromId, to: toId, amount });
    setPayingKey(null);
  };

  const settleTarget =
    settleView === "before" ? rawDebts.length : settlements.length;
  const [shownPaymentCount, setShownPaymentCount] = useState(settleTarget);
  const shownPaymentRef = useRef(settleTarget);
  useEffect(() => {
    const from = shownPaymentRef.current;
    if (from === settleTarget) return;
    const reduce = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const startAt = performance.now();
    const duration = reduce ? 0 : 480;
    let raf = 0;
    const tick = (now: number) => {
      const t = duration ? Math.min(1, (now - startAt) / duration) : 1;
      const eased = 1 - Math.pow(1 - t, 3);
      const value = Math.round(from + (settleTarget - from) * eased);
      shownPaymentRef.current = value;
      setShownPaymentCount(value);
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [settleTarget]);

  // ──────────────────────────────────────────────────────────────────────────
  // 🔥 L11 + L2: memoized ledger math. The L2 fix is applied surgically in
  // two spots below — settled-share crediting now distributes proportionally
  // across all payers instead of dumping the full settled amount onto the
  // first payer in paid_by. This matters for multi-payer expenses where the
  // current UI/store now blocks toggling settled (Batch 2 guard), but
  // pre-existing data with settled multi-payer rows is still calculated
  // correctly with this fix.
  //
  // I'm intentionally keeping this inline rather than calling getMemberLedger
  // because SettlementModal consumes the resulting shape and I want to avoid
  // any silent shape drift. Consolidation can happen in a focused later pass.
  // ──────────────────────────────────────────────────────────────────────────
  type LedgerItemRow = {
    name: string;
    share: string | null; // "1/2", "2/3"
    price: number;
  };

  type LedgerCallout = {
    kind: "tax" | "discount" | "adjustment";
    label: string;
    amount: number; // signed
  };

  type RichPaidItem = {
    title: string;
    amount: number;
    isNegative?: boolean;
    expenseDate?: string;
    totalExpense?: number;
    payerCount?: number;
    fromName?: string;
    // For settled credits — carry the underlying receipt
    itemRows?: LedgerItemRow[];
    callouts?: LedgerCallout[];
    paidByList?: { name: string; amount: number }[];
    splitType?: "exact" | "equal" | "adjustment";
    baseAmount?: number;
    memberCount?: number;
    weightShare?: string;
    isSettledCredit?: boolean;
    originalTitle?: string;
  };

  type RichOwedItem = {
    title: string;
    amount: number;
    subItems?: string[];
    extra?: number;
    isSettled?: boolean;
    originalAmount?: number;
    // rich fields
    expenseDate?: string;
    totalExpense?: number;
    paidByList?: { name: string; amount: number }[];
    splitType?: "exact" | "equal" | "adjustment";
    itemRows?: LedgerItemRow[];
    callouts?: LedgerCallout[];
    baseAmount?: number;
    memberCount?: number;
    // weighted "equally" split (3.3.1), e.g. "2/4"
    weightShare?: string;
  };

  type MemberDetail = {
    totalPaid: number;
    totalOwed: number;
    paidItems: RichPaidItem[];
    owedItems: RichOwedItem[];
  };

  const memberDetails = useMemo(() => {
    const result: Record<string, MemberDetail> = {};
    if (!trip) return result;

    trip.members.forEach((m) => {
      result[m.id] = {
        totalPaid: 0,
        totalOwed: 0,
        paidItems: [],
        owedItems: [],
      };
    });
    const billContext = new Map<string, Omit<RichPaidItem, "title" | "amount">>();

    trip.expenses.forEach((exp) => {
      const payerCount = Object.keys(exp.paidBy || {}).length;
      const memberCount = Object.keys(exp.owedBy || {}).length;
      const equalWeights =
        exp.splitType === "equal" ? getEqualSplitWeights(exp.owedBy) : null;
      const equalTotalWeight =
        equalWeights && isWeightedSplit(equalWeights)
          ? getTotalWeight(equalWeights)
          : 0;

      Object.entries(exp.paidBy || {}).forEach(([pId, pAmt]) => {
        if (result[pId]) {
          result[pId].totalPaid += pAmt;
          result[pId].paidItems.push({
            title: exp.title,
            amount: pAmt,
            expenseDate: exp.expenseDate,
            totalExpense: exp.totalAmount,
            payerCount,
          });
        }
      });

      const paidByList = Object.entries(exp.paidBy || {})
        .map(([id, amt]) => ({ name: getMemberName(id), amount: amt }))
        .sort((a, b) => b.amount - a.amount);

      Object.entries(exp.owedBy || {}).forEach(([id, amt]) => {
        if (!result[id] || amt <= 0) return;

        result[id].totalOwed += amt;
        const isSettled =
          !exp.paidBy?.[id] && getSharePaid(trip, exp.id, id) >= amt - 0.5;

        const itemRows: LedgerItemRow[] = [];
        const callouts: LedgerCallout[] = [];
        const subItems: string[] = [];
        let baseAmount = 0;
        let originalSum = 0;

        if (exp.splitType === "exact" && exp.items) {
          const myItems = exp.items.filter((i) => i.assignedTo.includes(id));
          myItems.forEach((i) => {
            const userShares = i.assignedTo.filter((u) => u === id).length;
            const totalShares = i.assignedTo.length;
            const share =
              totalShares > 1 ? `${userShares}/${totalShares}` : null;
            const myBaseShare = (i.price / totalShares) * userShares;
            baseAmount += myBaseShare;
            originalSum += myBaseShare;
            itemRows.push({ name: i.name, share, price: myBaseShare });

            const shareText = share ? ` (${share})` : "";
            subItems.push(
              `${i.name}${shareText} • ${formatMoney(myBaseShare, currencyCode)}`,
            );
          });

          const itemsSum = exp.items.reduce((s, i) => s + i.price, 0);
          const difference = exp.totalAmount - itemsSum;
          if (Math.abs(difference) > 0) {
            const extra = exp.adjustments?.[id] || 0;
            const diffShare = amt - baseAmount - extra;
            if (Math.abs(diffShare) >= 0.5) {
              callouts.push({
                kind: difference > 0 ? "tax" : "discount",
                label: difference > 0 ? "tax & tip" : "group discount",
                amount: diffShare,
              });
              subItems.push(
                `${difference > 0 ? "tax & tip" : "global discount"} • ${diffShare > 0 ? "+" : "-"}${formatMoney(Math.abs(diffShare), currencyCode)}`,
              );
            }
          }
        } else if (exp.splitType === "adjustment") {
          const extra = exp.adjustments?.[id] || 0;
          baseAmount = amt - extra;
          if (extra > 0) {
            subItems.push(
              `debt after split • ${formatMoney(amt - extra, currencyCode)}`,
            );
            subItems.push(
              `adjusted bill • +${formatMoney(extra, currencyCode)}`,
            );
          }
        } else {
          baseAmount = amt - (exp.adjustments?.[id] || 0);
        }

        const adjExtra = exp.adjustments?.[id] || 0;
        if (adjExtra && exp.splitType !== "adjustment") {
          callouts.push({
            kind: "adjustment",
            label: "manual adjustment",
            amount: adjExtra,
          });
        } else if (adjExtra && exp.splitType === "adjustment") {
          callouts.push({
            kind: "adjustment",
            label: "manual adjustment",
            amount: adjExtra,
          });
        }

        const weightShare = equalTotalWeight
          ? `${equalWeights![id] || 1}/${equalTotalWeight}`
          : undefined;

        result[id].owedItems.push({
          title: exp.title,
          amount: amt,
          weightShare,
          subItems: subItems.length > 0 ? subItems : undefined,
          extra: exp.adjustments?.[id],
          isSettled,
          originalAmount: originalSum > 0 ? originalSum : undefined,
          expenseDate: exp.expenseDate,
          totalExpense: exp.totalAmount,
          paidByList,
          splitType: exp.splitType,
          itemRows,
          callouts,
          baseAmount,
          memberCount,
        });

        // the receipt behind this share, for a payment tagged with this bill
        billContext.set(`${exp.id}:${id}`, {
          expenseDate: exp.expenseDate,
          totalExpense: exp.totalAmount,
          payerCount,
          originalTitle: exp.title,
          itemRows,
          callouts,
          paidByList,
          splitType: exp.splitType,
          baseAmount,
          memberCount,
          weightShare,
        });
      });
    });

    // 3.5: recorded payments. the payer gets credit (as if they'd fronted
    // that much), the receiver has it taken back off what they fronted.
    (trip.payments || []).forEach((p) => {
      const ctx = p.expenseId
        ? billContext.get(`${p.expenseId}:${p.from}`)
        : undefined;
      if (result[p.from]) {
        result[p.from].totalPaid += p.amount;
        result[p.from].paidItems.push(
          ctx
            ? {
                ...ctx,
                title: `✓ settled ${ctx.originalTitle}`,
                amount: p.amount,
                isSettledCredit: true,
              }
            : {
                title: `✓ paid ${getMemberName(p.to)}`,
                amount: p.amount,
                expenseDate: p.paidAt,
              },
        );
      }
      if (result[p.to]) {
        result[p.to].totalPaid -= p.amount;
        result[p.to].paidItems.push({
          title: ctx
            ? `received from ${getMemberName(p.from)} for ${ctx.originalTitle}`
            : `received from ${getMemberName(p.from)}`,
          amount: -p.amount,
          isNegative: true,
          expenseDate: ctx?.expenseDate ?? p.paidAt,
          totalExpense: ctx?.totalExpense,
          fromName: getMemberName(p.from),
        });
      }
    });

    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trip, currencyCode]);

  const totalTripCost = useMemo(
    () => trip?.expenses.reduce((sum, exp) => sum + exp.totalAmount, 0) || 0,
    [trip?.expenses],
  );
  // the hero total rolls to its new value when a bill is added/edited/removed
  const heroTotal = useCountUp(totalTripCost, Boolean(trip));
  // expense rows that just arrived get an enter animation (not on page load)
  const freshExpenseIds = useFreshKeys(
    (trip?.expenses ?? []).map((e) => e.id),
    Boolean(trip),
  );

  if (isLoading && !trip) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center p-6 bg-[#fdfbf7]">
        <LoadingState />
      </main>
    );
  }

  if (!trip) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center p-6 bg-[#fdfbf7]">
        <div className="text-6xl mb-6 grayscale opacity-50" aria-hidden="true">
          🪹
        </div>
        <p className="text-sm text-stone-500 font-bold">
          hmm, couldn&apos;t find this trip. it may have been deleted, or
          auto-deleted after 7 days without being kept.
        </p>
        <button
          onClick={handleSmartBack}
          className="mt-6 px-6 py-3 bg-white border-2 border-stone-200 rounded-full text-sm text-stone-700 font-bold hover:border-emerald-500 hover:text-emerald-600 hover:-translate-y-1 transition-all shadow-sm"
        >
          ← head back home
        </button>
      </main>
    );
  }

  return (
    <main className="flex min-h-screen flex-col items-center p-6 bg-[#fdfbf7] pb-40 text-stone-800 font-sans selection:bg-emerald-200 selection:text-emerald-900">
      <div className="w-full max-w-md lg:max-w-6xl relative">
        {/* top navigation */}
        <div className="flex justify-between items-center mb-6">
          <button
            onClick={handleSmartBack}
            aria-label="back"
            className="w-11 h-11 flex items-center justify-center rounded-full bg-white shadow-sm border border-stone-100 text-stone-500 hover:text-emerald-600 hover:scale-110 hover:-translate-y-0.5 active:scale-95 transition-all"
          >
            <svg
              className="w-5 h-5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2.5}
                d="M15 19l-7-7 7-7"
              />
            </svg>
          </button>
          <div className="flex items-center gap-2">
            {!isOwner && (
              <button
                onClick={handleToggleBookmark}
                aria-label={isLinked ? "remove bookmark" : "save to dashboard"}
                aria-pressed={isLinked}
                className={`w-11 h-11 rounded-full transition-all flex items-center justify-center hover:scale-110 hover:-translate-y-0.5 active:scale-95 ${isLinked ? "text-emerald-600 bg-emerald-100 border border-emerald-200" : "text-stone-400 bg-white border border-stone-100 shadow-sm"}`}
              >
                <svg
                  className="w-5 h-5"
                  fill={isLinked ? "currentColor" : "none"}
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z"
                  />
                </svg>
              </button>
            )}
            <button
              onClick={handleShare}
              disabled={isSharing}
              aria-label="share trip"
              className="w-11 h-11 flex items-center justify-center rounded-full bg-white border border-stone-100 shadow-sm text-stone-400 hover:text-emerald-600 hover:scale-110 hover:-translate-y-0.5 active:scale-95 transition-all disabled:opacity-70 disabled:hover:scale-100 disabled:active:scale-100"
            >
              {isSharing ? (
                <div
                  className="w-5 h-5 border-2 border-stone-200 border-t-emerald-500 rounded-full animate-spin"
                  aria-hidden="true"
                ></div>
              ) : (
                <svg
                  className="w-5 h-5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2.5}
                    d="M4 12v8a2 2 0 002 2h12a2 2 0 002-2v-8m-4-6l-4-4m0 0L8 6m4-4v13"
                  />
                </svg>
              )}
            </button>
            {isOwner && (
              <button
                onClick={() => setShowSettings(true)}
                aria-label="trip settings"
                className="w-11 h-11 flex items-center justify-center rounded-full bg-white border border-stone-100 shadow-sm text-stone-400 hover:text-emerald-600 hover:scale-110 hover:-translate-y-0.5 active:scale-95 transition-all"
              >
                <svg
                  className="w-5 h-5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
                  />
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                  />
                </svg>
              </button>
            )}
          </div>
        </div>

        {/* desktop: the trip turns into a dashboard — a sticky left rail carries
            the whole summary (status, hero total, collaborative toggle, members)
            while the right pane is the expense feed + settlement ledger. below
            lg it collapses back to the original single-column stack. */}
        <div className="lg:grid lg:grid-cols-2 lg:gap-8 lg:items-start">
          {/* left column — sticky trip summary rail */}
          <div className="lg:sticky lg:top-6 lg:self-start">
        {/* retention pill — kept trips are never auto-deleted; everything
            else counts down 7 days from the last activity. owner-only keep. */}
        <div className="mb-4 z-10 relative">
          <div
            className={`flex items-center w-full px-5 sm:px-6 py-3.5 shadow-sm backdrop-blur-xl border rounded-full transition-colors duration-500 ${isKept ? "bg-emerald-50 border-emerald-200" : isExpiringSoon ? "bg-rose-50 border-rose-200" : "bg-white border-stone-200"}`}
          >
            <div className="relative flex items-center justify-center shrink-0 mr-4">
              <span
                className={`relative z-10 text-lg ${isExpiringSoon ? "animate-pulse" : ""}`}
                aria-hidden="true"
              >
                {isKept ? "📌" : isExpiringSoon ? "⚠️" : "⏳"}
              </span>
            </div>
            <div className="flex flex-col flex-1 min-w-0 justify-center pt-0.5">
              <span
                className={`text-[11px] font-black tracking-widest uppercase leading-none truncate ${isKept ? "text-emerald-800" : isExpiringSoon ? "text-rose-800" : "text-stone-800"}`}
              >
                {isKept ? "kept forever" : retention.label}
              </span>
              <span
                className={`text-[9px] font-bold mt-1 tracking-wider uppercase truncate ${isKept ? "text-emerald-600" : isExpiringSoon ? "text-rose-600" : "text-stone-500"}`}
              >
                {isKept
                  ? "won't be auto-deleted"
                  : isOwner
                    ? `last active ${timeAgo(trip.updatedAt || trip.createdAt)}`
                    : "ask the trip owner to keep it"}
              </span>
            </div>
            {isOwner && !isKept && (
              <button
                onClick={async () => {
                  await setTripKept(trip.id, true);
                  showAlert(
                    "this trip won't be auto-deleted. stop keeping it anytime from trip settings.",
                    "kept forever 📌",
                    "success",
                  );
                }}
                className="shrink-0 mr-2 px-3 h-9 rounded-full bg-stone-900 text-white text-[11px] font-black hover:bg-stone-800 active:scale-95 transition-all shadow-sm"
              >
                keep 📌
              </button>
            )}
            <button
              onClick={() =>
                showAlert(
                  isKept
                    ? `${RETENTION_RULE} this trip is kept${isOwner ? " — stop keeping it from trip settings" : ""}.`
                    : RETENTION_RULE,
                  "how keeping works 📌",
                  "info",
                )
              }
              aria-label="retention policy info"
              className={`w-9 h-9 shrink-0 rounded-full flex items-center justify-center transition-all active:scale-90 ${isKept ? "bg-emerald-100 text-emerald-700 hover:bg-emerald-200" : isExpiringSoon ? "bg-rose-100 text-rose-700 hover:bg-rose-200" : "bg-stone-100 text-stone-500 hover:bg-stone-200 hover:text-stone-800"}`}
            >
              <svg
                className="w-5 h-5"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2.5}
                  d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                />
              </svg>
            </button>
          </div>
        </div>

        {/* hero dashboard — flat emerald boarding pass: a dotted travel trail
            loops across the background, then the title, and the total on a
            white panel. same-hue glows only, no gradients — the nest look. */}
        <div className="bg-emerald-600 text-white rounded-[2.5rem] lg:rounded-[2rem] p-6 pt-8 shadow-[0_10px_24px_rgba(16,185,129,0.18)] mb-10 lg:mb-6 flex flex-col relative overflow-hidden">
          <div
            className="hero-drift absolute top-0 right-0 w-52 h-52 bg-emerald-400/40 rounded-full blur-3xl -mr-16 -mt-16"
            aria-hidden="true"
          ></div>
          <div
            className="hero-drift-alt absolute bottom-0 left-0 w-40 h-40 bg-emerald-300/25 rounded-full blur-2xl -ml-12 -mb-12"
            aria-hidden="true"
          ></div>
          {/* travel trail — dots march slowly from bottom-left, loop once,
              and land on a pin top-right */}
          <svg
            className="absolute inset-0 w-full h-full pointer-events-none"
            viewBox="0 0 400 300"
            preserveAspectRatio="xMidYMid slice"
            fill="none"
            aria-hidden="true"
          >
            <path
              className="route-march"
              d="M -10 260 C 25 205, 10 150, 48 118 C 88 84, 102 34, 66 28 C 30 22, 34 80, 82 74 C 170 62, 262 34, 341 58"
              stroke="rgba(255,255,255,0.28)"
              strokeWidth="3"
              strokeLinecap="round"
              strokeDasharray="1 11"
            />
            <circle cx="350" cy="62" r="9" stroke="rgba(255,255,255,0.35)" strokeWidth="3" />
            <circle cx="350" cy="62" r="3" fill="rgba(255,255,255,0.5)" />
          </svg>

          <h1 className="text-3xl font-extrabold tracking-tight leading-tight text-center relative z-10 break-words">
            {trip.name}
          </h1>
          <div className="mt-1.5 flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 text-xs font-bold text-emerald-100 relative z-10">
            <span>{formatDisplayDateTime(trip.createdAt).toLowerCase()}</span>
            <span className="text-emerald-300" aria-hidden="true">
              ·
            </span>
            <span>
              by{" "}
              <span className="text-white">
                {isOwner ? "you" : trip.owner_name || "the host"}
              </span>{" "}
              👑
            </span>
          </div>

          {/* the total — the loudest thing on the card */}
          <div className="mt-5 bg-white text-emerald-700 rounded-3xl px-5 pt-3.5 pb-4 @container relative z-10 overflow-hidden isolate shadow-[0_10px_24px_rgba(6,78,59,0.2)]">
            {/* texture: a faint dot grid plus a coin-stamp peeking from the
                corner — flat shapes, kept well under the amount */}
            <div
              className="amount-dots absolute inset-0 -z-10"
              aria-hidden="true"
            ></div>
            <div
              className="absolute -right-10 -bottom-12 w-36 h-36 rounded-full border-[14px] border-emerald-100 -z-10"
              aria-hidden="true"
            ></div>
            <div
              className="absolute -left-6 -top-6 w-16 h-16 rounded-full bg-emerald-100/80 -z-10"
              aria-hidden="true"
            ></div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-black tracking-widest uppercase text-emerald-500">
                total spent
              </span>
              <span className="text-[10px] font-black tracking-widest uppercase text-emerald-600 bg-emerald-50 border border-emerald-100 px-2 py-0.5 rounded-md">
                {isKept ? "📌 kept trip" : "💸 active trip"}
              </span>
            </div>
            {/* one line, always: the size is the breakpoint's cap, shrunk
                further when the digits wouldn't fit the panel (100cqi). each
                glyph is ~0.52em wide (0.55 for headroom); 2.5rem leaves room for the symbol */}
            <div
              className={`mt-2 text-center ${formatMoney(totalTripCost, currencyCode).length > 9 ? "[--hero-max:2.25rem] lg:[--hero-max:1.875rem]" : "[--hero-max:3rem] lg:[--hero-max:2.25rem]"} font-black tracking-tighter leading-none whitespace-nowrap`}
              style={{
                fontSize: `min(var(--hero-max), calc((100cqi - 2.5rem) / ${(
                  formatMoney(totalTripCost, currencyCode).length * 0.55
                ).toFixed(2)}))`,
              }}
            >
              <span className="text-2xl text-emerald-400 align-top mr-1">
                {currencySymbol}
              </span>
              {/* rolls + pops when the total changes (size is picked from
                  the final value above, so it never jumps mid-count) */}
              <span
                className={`inline-block tabular-nums ${heroTotal.counting ? "settle-pop" : ""}`}
              >
                {formatMoney(heroTotal.value, currencyCode)}
              </span>
            </div>
          </div>

          {/* footer: access on the left, sync on the right */}
          <div className="mt-4 flex items-center justify-between gap-3 relative z-10">
            <span
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-black tracking-wider uppercase ${trip.is_collaborative ? "bg-white text-emerald-700" : "bg-black/20 text-emerald-50"}`}
            >
              <span aria-hidden="true">
                {trip.is_collaborative ? "🤝" : "👀"}
              </span>
              {trip.is_collaborative ? "open to edit" : "view only"}
            </span>
            <span className="flex items-center gap-1.5 text-[11px] font-bold text-emerald-50">
              {isSyncing ? (
                <>
                  <span
                    className="w-3 h-3 border-2 border-emerald-200 border-t-transparent rounded-full animate-spin"
                    aria-hidden="true"
                  ></span>
                  syncing magically ✨
                </>
              ) : (
                <>
                  <span
                    className="w-2 h-2 bg-emerald-300 rounded-full shadow-[0_0_8px_rgba(110,231,183,0.9)] animate-pulse"
                    aria-hidden="true"
                  ></span>
                  safely saved in cloud
                </>
              )}
            </span>
          </div>
        </div>

        {/* 🔥 A2: collaborative-mode toggle is now a real switch */}
        {isOwner && (
          <div className="bg-white border-2 border-stone-100 rounded-3xl p-5 shadow-sm mb-10 lg:mb-6 flex items-center justify-between group hover:border-emerald-200 transition-colors animate-in slide-in-from-bottom-4 duration-500">
            <div className="flex flex-col">
              <span className="font-black text-stone-800 text-base flex items-center gap-2">
                🌐 collaborative mode
              </span>
              <span className="text-[11px] font-bold text-stone-400 mt-1 uppercase tracking-wider">
                {trip.is_collaborative
                  ? "anyone with the link can add expenses"
                  : "only you can add expenses"}
              </span>
            </div>
            <label className="cursor-pointer shrink-0">
              <input
                type="checkbox"
                role="switch"
                checked={trip.is_collaborative ?? false}
                aria-checked={trip.is_collaborative ?? false}
                aria-label="collaborative mode"
                onChange={() =>
                  toggleCollaborative(trip.id, !trip.is_collaborative)
                }
                className="sr-only peer"
              />
              <div
                className={`relative w-14 h-8 rounded-full transition-colors duration-300 ease-in-out shadow-inner peer-focus-visible:ring-4 peer-focus-visible:ring-emerald-100 ${trip.is_collaborative ? "bg-emerald-500" : "bg-stone-200"}`}
                aria-hidden="true"
              >
                <div
                  className={`absolute top-1 left-1 w-6 h-6 bg-white rounded-full shadow-md transform transition-transform duration-300 ease-[cubic-bezier(0.34,1.56,0.64,1)] ${trip.is_collaborative ? "translate-x-6" : "translate-x-0"}`}
                />
              </div>
            </label>
          </div>
        )}

        {/* crew section */}
        <section className="mb-10 animate-in fade-in slide-in-from-bottom-4 duration-500 delay-100">
          <div className="flex justify-between items-center mb-4 px-1">
            <div className="flex items-center gap-2">
              <h2 className="text-xl font-extrabold text-stone-800">
                members 🤘
              </h2>
              <button
                onClick={() =>
                  showAlert(
                    "just type their names! anyone you add here is just a local profile for this trip.",
                    "how members work 👥",
                    "info",
                  )
                }
                aria-label="how members work"
                className="w-6 h-6 rounded-full bg-stone-200 text-stone-500 hover:bg-stone-300 hover:text-stone-700 flex items-center justify-center transition-colors"
              >
                <svg
                  className="w-3.5 h-3.5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={3}
                    d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                </svg>
              </button>
            </div>
            {canEdit && (
              <button
                onClick={() => setIsMemberModalOpen(true)}
                className="group flex items-center gap-2.5 text-xs font-bold px-3 py-1.5 sm:px-4 sm:py-2 bg-white border-2 border-stone-200 text-stone-600 rounded-xl hover:bg-stone-800 hover:text-white hover:border-stone-800 transition-all active:scale-95 shadow-sm"
              >
                {trip.members.length === 0 ? (
                  <span>add member(s)</span>
                ) : (
                  <>
                    <span className="flex items-center justify-center bg-stone-100 text-stone-500 min-w-5.5 h-5.5 px-1.5 rounded-lg group-hover:bg-stone-700 group-hover:text-stone-300 transition-colors">
                      {trip.members.length}
                    </span>
                    <span>edit member(s)</span>
                  </>
                )}
              </button>
            )}
          </div>
          {trip.members.length === 0 ? (
            <div className="p-6 border-2 border-dashed border-stone-200 rounded-3xl text-center bg-white/50">
              <p className="text-sm font-bold text-stone-400">
                no members yet! add some friends to start splitting.
              </p>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2 mb-3">
              {trip.members.map((member) => (
                <div
                  key={member.id}
                  className="pl-1.5 pr-4 py-1.5 bg-white border-2 border-stone-100 shadow-sm rounded-full text-sm font-bold flex items-center gap-2 hover:-translate-y-1 hover:shadow-md hover:border-emerald-200 transition-all cursor-default group"
                >
                  <div
                    className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-black border transition-transform group-hover:scale-110 group-hover:rotate-6 ${getAvatarColor(member.name)}`}
                    aria-hidden="true"
                  >
                    {getInitials(member.name)}
                  </div>
                  <span className="text-stone-700">{member.name}</span>
                </div>
              ))}
            </div>
          )}
        </section>

          </div>
          {/* right column — the expense feed + settlement ledger */}
          <div className="min-w-0">
        {/* expenses section */}
        <section className="animate-in fade-in slide-in-from-bottom-4 duration-500 delay-200">
          <div className="flex justify-between items-end mb-4 px-1">
            <div className="flex items-center gap-2">
              <h2 className="text-xl font-extrabold text-stone-800">
                expenses/bills 🧾
              </h2>
              <button
                onClick={() =>
                  showAlert(
                    "add your group receipts here! inside, you can choose to split the bill equally, type in exact amounts, or scan the receipt and assign individual items.",
                    "how expenses work 💸",
                    "info",
                  )
                }
                aria-label="how expenses work"
                className="w-6 h-6 rounded-full bg-stone-200 text-stone-500 hover:bg-stone-300 hover:text-stone-700 flex items-center justify-center transition-colors"
              >
                <svg
                  className="w-3.5 h-3.5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={3}
                    d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                </svg>
              </button>
            </div>
          </div>

          {trip.expenses.length > 0 && (
            <div className="flex gap-2 mb-5">
              <CustomSelect
                value={filterCategory}
                onChange={(val) => setFilterCategory(val)}
                options={[
                  { value: "all", label: "all categories" },
                  ...usedCategories.map((c) => ({ value: c, label: c })),
                ]}
                className="flex-1 min-w-0"
              />
              <CustomSelect
                value={sortBy}
                onChange={(val) =>
                  setSortBy(
                    val as "newest" | "oldest" | "amount_high" | "amount_low",
                  )
                }
                options={[
                  { value: "newest", label: "latest first" },
                  { value: "oldest", label: "oldest first" },
                  { value: "amount_high", label: "highest $$" },
                  { value: "amount_low", label: "lowest $$" },
                ]}
                className="flex-1 min-w-0"
              />
            </div>
          )}

          <div className="space-y-5">
            {processedExpenses.length === 0 ? (
              <div className="text-center py-16 bg-white rounded-4xl shadow-sm border-2 border-dashed border-stone-200">
                <div
                  className="text-5xl mb-4 animate-bounce inline-block"
                  aria-hidden="true"
                >
                  🍔
                </div>
                <h3 className="text-lg font-extrabold text-stone-800 mb-1">
                  tab is empty!
                </h3>
                <span className="text-sm font-bold text-stone-400">
                  add the first expense to get started.
                </span>
              </div>
            ) : (
              expenseGroups.map((group) => (
                <div key={group.key}>
                  {group.label && (
                    <div className="flex items-baseline justify-between px-2 mb-1.5">
                      <span className="text-[11px] font-black text-stone-400 uppercase tracking-widest">
                        {group.label}
                      </span>
                      <span className="text-[11px] font-bold text-stone-400 tabular-nums">
                        {currencySymbol}
                        {formatMoney(group.total, currencyCode)}
                      </span>
                    </div>
                  )}
                  <div className="bg-white rounded-3xl border-2 border-stone-100 shadow-sm divide-y divide-stone-100 overflow-hidden">
                    {group.items.map((exp) => {
                      const payerIds = Object.keys(exp.paidBy);
                      const payerLabel =
                        payerIds.length > 1
                          ? `${payerIds.length} payers`
                          : `${getMemberName(payerIds[0])} paid`;
                      const splitLabel =
                        exp.splitType === "exact"
                          ? "by item"
                          : exp.splitType === "equal"
                            ? "equally"
                            : "custom";
                      // people who owe a share someone else fronted
                      const debtorIds = Object.entries(exp.owedBy)
                        .filter(([id, amt]) => amt > 0 && !exp.paidBy[id])
                        .map(([id]) => id);
                      const settledCount = debtorIds.filter(
                        (id) =>
                          getSharePaid(trip, exp.id, id) >=
                          exp.owedBy[id] - 0.5,
                      ).length;
                      const allSettled =
                        debtorIds.length > 0 &&
                        settledCount === debtorIds.length;
                      // inside a day group the time is enough; flat lists
                      // (amount sorts) need the date back
                      const when = formatDisplayDateTime(
                        exp.expenseDate,
                        group.label
                          ? { hour: "numeric", minute: "2-digit" }
                          : { month: "short", day: "numeric" },
                      ).toLowerCase();
                      return (
                        <button
                          key={exp.id}
                          onClick={() => setExpandedExpenseId(exp.id)}
                          aria-haspopup="dialog"
                          className={`w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-stone-50/80 active:bg-stone-100 transition-colors group ${freshExpenseIds.has(exp.id) ? "settle-row-in" : ""}`}
                        >
                          <div
                            className="shrink-0 w-11 h-11 rounded-2xl bg-stone-50 flex items-center justify-center text-lg"
                            aria-hidden="true"
                          >
                            {CATEGORY_EMOJI[exp.category || "other"] ?? "🧾"}
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="font-extrabold text-[15px] text-stone-800 truncate group-hover:text-emerald-700 transition-colors">
                              {exp.title}
                            </p>
                            <p className="text-xs font-bold text-stone-400 truncate">
                              {when} · {payerLabel} · {splitLabel}
                            </p>
                          </div>
                          <div className="shrink-0 flex flex-col items-end gap-0.5">
                            <span className="text-[15px] font-black text-stone-800 tabular-nums">
                              <span className="text-stone-400 font-bold mr-0.5">
                                {currencySymbol}
                              </span>
                              {formatMoney(exp.totalAmount, currencyCode)}
                            </span>
                            {settledCount > 0 && (
                              <span
                                className={`text-[10px] font-black tabular-nums ${allSettled ? "text-emerald-600" : "text-stone-400"}`}
                              >
                                {allSettled
                                  ? "all paid ✓"
                                  : `${settledCount}/${debtorIds.length} paid`}
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>

          {/* 3.2: bill details live in a sheet so the feed stays scannable */}
          {sheetPresence.render &&
            shownSheetExpense &&
            (() => {
              const exp = shownSheetExpense;
              const payersEntries = Object.entries(exp.paidBy);
              const isMultiPayer = payersEntries.length > 1;
              const itemsSum =
                exp.splitType === "exact" && exp.items
                  ? exp.items.reduce((acc, item) => acc + item.price, 0)
                  : 0;
              const difference = exp.totalAmount - itemsSum;
              const equalWeights =
                exp.splitType === "equal"
                  ? getEqualSplitWeights(exp.owedBy)
                  : null;
              const showEqualWeights =
                !!equalWeights && isWeightedSplit(equalWeights);
              const equalTotalWeight = equalWeights
                ? getTotalWeight(equalWeights)
                : 0;
              return (
                <div
                  data-closing={sheetPresence.closing || undefined}
                  className="fixed inset-0 bg-stone-900/40 backdrop-blur-md z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-300"
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="expense-sheet-title"
                  onClick={() => setExpandedExpenseId(null)}
                >
                  <div
                    ref={expenseSheetRef}
                    className="bg-[#fdfbf7] w-full max-w-md lg:max-w-lg max-h-[90dvh] rounded-t-[2.5rem] sm:rounded-[2.5rem] shadow-2xl flex flex-col animate-in slide-in-from-bottom-full sm:zoom-in-95 duration-500 overflow-hidden relative"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <SheetHandle />
                    {/* header: what, when, how much, who paid */}
                    <div className="px-6 pt-8 sm:pt-6 pb-5 border-b-2 border-stone-100 bg-white">
                      <div className="flex items-start gap-3">
                        <div
                          className="shrink-0 w-12 h-12 rounded-2xl bg-stone-50 flex items-center justify-center text-2xl"
                          aria-hidden="true"
                        >
                          {CATEGORY_EMOJI[exp.category || "other"] ?? "🧾"}
                        </div>
                        <div className="flex-1 min-w-0">
                          <h2
                            id="expense-sheet-title"
                            className="text-lg font-black text-stone-800 leading-tight break-words"
                          >
                            {exp.title}
                          </h2>
                          <p className="text-[11px] font-bold text-stone-400 mt-0.5">
                            {formatDisplayDateTime(exp.expenseDate).toLowerCase()}
                          </p>
                        </div>
                        <button
                          onClick={() => setExpandedExpenseId(null)}
                          aria-label="close"
                          className="shrink-0 w-9 h-9 bg-stone-100 rounded-full flex items-center justify-center text-stone-500 hover:bg-stone-200 active:scale-90 transition-all font-bold"
                        >
                          ×
                        </button>
                      </div>
                      <div className="flex items-end justify-between gap-3 mt-4">
                        <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                          <span className="px-2 py-0.5 bg-stone-100 text-stone-500 rounded-md text-[10px] tracking-widest uppercase font-bold">
                            {exp.category || "other"}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-md text-[10px] tracking-widest uppercase border font-bold ${exp.splitType === "exact" ? "border-indigo-100 text-indigo-500 bg-indigo-50" : exp.splitType === "equal" ? "border-emerald-100 text-emerald-500 bg-emerald-50" : "border-amber-100 text-amber-500 bg-amber-50"}`}
                          >
                            {exp.splitType === "exact"
                              ? "by item"
                              : exp.splitType === "equal"
                                ? "equally"
                                : "custom"}
                          </span>
                          {isMultiPayer ? (
                            <button
                              onClick={() => setPayerBreakdownExpense(exp)}
                              aria-label={`view breakdown for ${payersEntries.length} payers`}
                              className="inline-flex items-center gap-1 px-2 py-0.5 bg-stone-100 text-stone-600 hover:bg-stone-200 rounded-md text-[10px] font-black tracking-widest uppercase transition-colors active:scale-95"
                            >
                              👥 {payersEntries.length} payers
                              <span className="text-stone-400" aria-hidden="true">
                                ›
                              </span>
                            </button>
                          ) : (
                            <span className="text-xs font-bold text-stone-500 truncate">
                              paid by{" "}
                              <span className="text-stone-800">
                                {getMemberName(payersEntries[0][0])}
                              </span>
                            </span>
                          )}
                        </div>
                        <span className="shrink-0 text-2xl font-black text-emerald-600 tabular-nums leading-none">
                          {currencySymbol}
                          {formatMoney(exp.totalAmount, currencyCode)}
                        </span>
                      </div>
                    </div>

                    <div className="flex-1 overflow-y-auto overscroll-contain px-5 py-5">
                        {exp.splitType === "exact" &&
                          exp.items &&
                          exp.items.length > 0 && (
                            <div className="mb-5 space-y-2">
                              <span className="text-[10px] font-black text-stone-400 uppercase tracking-widest px-1">
                                receipt items
                              </span>
                              <div className="bg-white rounded-2xl px-4 py-3 flex flex-col gap-2.5 border border-stone-100 shadow-sm">
                                {exp.items.map((item) => (
                                  <div
                                    key={item.id}
                                    className="flex justify-between items-center text-sm"
                                  >
                                    <div className="flex flex-col">
                                      <span className="font-bold text-stone-700">
                                        {item.name}
                                      </span>
                                      <span className="text-[10px] sm:text-xs font-bold text-stone-400 mt-0.5">
                                        {Array.from(new Set(item.assignedTo))
                                          .map((id) => getMemberName(id))
                                          .join(", ")}
                                      </span>
                                    </div>
                                    <span className="font-black text-stone-600">
                                      {currencySymbol}
                                      {formatMoney(item.price, currencyCode)}
                                    </span>
                                  </div>
                                ))}
                              </div>
                              {Math.abs(difference) > 0 && (
                                <div className="px-4 py-3 bg-amber-50 border border-amber-100 rounded-2xl text-xs font-bold text-amber-800 flex items-start gap-2.5">
                                  <span
                                    className="text-xl leading-none"
                                    aria-hidden="true"
                                  >
                                    💡
                                  </span>
                                  <p className="leading-tight">
                                    subtotal is{" "}
                                    <span className="font-black">
                                      {currencySymbol}
                                      {formatMoney(itemsSum, currencyCode)}
                                    </span>
                                    . the extra{" "}
                                    <span className="font-black">
                                      {currencySymbol}
                                      {formatMoney(
                                        Math.abs(difference),
                                        currencyCode,
                                      )}
                                    </span>{" "}
                                    {difference > 0 ? "tax/tip" : "discount"} is
                                    split fairly across the items.
                                  </p>
                                </div>
                              )}
                            </div>
                          )}

                        <div className="space-y-2">
                          <span className="text-[10px] font-black text-stone-400 uppercase tracking-widest px-1">
                            who owes what
                          </span>
                          {canEdit && !isMultiPayer && (
                            <p className="text-[11px] font-bold text-stone-400 px-1 -mt-1">
                              someone paid {getMemberName(payersEntries[0]?.[0])}{" "}
                              back for this bill? mark them paid — it&apos;s
                              ticked off in who pays who too.
                            </p>
                          )}
                          <div className="bg-white rounded-2xl border border-stone-100 shadow-sm divide-y divide-stone-100 overflow-hidden">
                          {Object.entries(exp.owedBy).map(
                            ([memberId, amount]) => {
                              const isPayer = payersEntries.some(
                                ([id]) => id === memberId,
                              );
                              const canMarkPaid =
                                !isPayer &&
                                canEdit &&
                                !isMultiPayer;
                              // 3.5: paid vs the share as it stands now, so
                              // an edit after marking shows what's left
                              const sharePaid = isPayer
                                ? 0
                                : getSharePaid(trip, exp.id, memberId);
                              const shareLeft = amount - sharePaid;
                              const isSettled =
                                sharePaid > 0 && shareLeft < 0.5;
                              const isPartial =
                                sharePaid > 0 && shareLeft >= 0.5;
                              const overpaid = -shareLeft;
                              const extra = exp.adjustments?.[memberId];

                              const memberBaseSum =
                                exp.splitType === "exact" && exp.items
                                  ? exp.items
                                      .filter((i) =>
                                        i.assignedTo.includes(memberId),
                                      )
                                      .reduce((acc, i) => {
                                        const userShares = i.assignedTo.filter(
                                          (id) => id === memberId,
                                        ).length;
                                        return (
                                          acc +
                                          (i.price / i.assignedTo.length) *
                                            userShares
                                        );
                                      }, 0)
                                  : 0;
                              const memberDiffShare =
                                amount - memberBaseSum - (extra || 0);

                              return (
                                <div
                                  key={memberId}
                                  className="flex flex-col px-4 py-3"
                                >
                                  <div className="flex justify-between items-center w-full">
                                    <div className="flex items-center gap-3 min-w-0 flex-1">
                                      <div
                                        className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 text-xs font-black border ${getAvatarColor(getMemberName(memberId))}`}
                                        aria-hidden="true"
                                      >
                                        {getInitials(getMemberName(memberId))}
                                      </div>
                                      <span
                                        className={`text-sm sm:text-base font-extrabold truncate ${isSettled ? "text-stone-400" : "text-stone-800"}`}
                                      >
                                        {getMemberName(memberId)}
                                      </span>
                                      {showEqualWeights && (
                                        <span className="text-[9px] font-black text-stone-500 bg-stone-100 border border-stone-200/60 px-1.5 py-0.5 rounded-md shrink-0 tabular-nums leading-none">
                                          {equalWeights![memberId] || 1}/
                                          {equalTotalWeight}
                                        </span>
                                      )}
                                    </div>
                                    <div className="flex items-center gap-3 shrink-0 pl-2">
                                      {canMarkPaid ? (
                                        <button
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            if (isSettled) {
                                              unmarkSharePaid(
                                                tripId,
                                                exp.id,
                                                memberId,
                                              );
                                            } else {
                                              markSharePaid(
                                                tripId,
                                                exp.id,
                                                memberId,
                                              );
                                            }
                                          }}
                                          aria-label={
                                            isSettled
                                              ? `mark ${getMemberName(memberId)} unpaid`
                                              : isPartial
                                                ? `mark the rest of ${getMemberName(memberId)}'s share paid`
                                                : `mark ${getMemberName(memberId)} paid`
                                          }
                                          className={`text-[11px] font-bold px-3 py-1.5 rounded-lg transition-colors ${isSettled ? "bg-emerald-50 text-emerald-600 hover:bg-rose-50 hover:text-rose-600" : isPartial ? "bg-amber-50 text-amber-700 hover:bg-emerald-100 hover:text-emerald-700" : "bg-stone-100 text-stone-600 hover:bg-emerald-100 hover:text-emerald-700"}`}
                                        >
                                          {isSettled
                                            ? "paid ✓"
                                            : isPartial
                                              ? "pay rest"
                                              : "mark paid"}
                                        </button>
                                      ) : (
                                        isSettled && (
                                          <span className="text-[11px] font-bold px-3 py-1.5 bg-emerald-50 text-emerald-600 rounded-lg">
                                            paid ✓
                                          </span>
                                        )
                                      )}
                                      <div className="flex flex-col items-end min-w-17.5 sm:min-w-21.25">
                                        <span
                                          className={`font-black text-lg leading-none ${isSettled ? "text-stone-300 line-through decoration-2" : "text-stone-800"}`}
                                        >
                                          {currencySymbol}
                                          {formatMoney(amount, currencyCode)}
                                        </span>
                                        {isPartial && (
                                          <span className="text-[10px] font-black text-amber-600 tabular-nums mt-1 whitespace-nowrap">
                                            {currencySymbol}
                                            {formatMoney(shareLeft, currencyCode)}{" "}
                                            left
                                          </span>
                                        )}
                                        {isSettled && overpaid >= 0.5 && (
                                          <span className="text-[10px] font-black text-sky-600 tabular-nums mt-1 whitespace-nowrap">
                                            overpaid {currencySymbol}
                                            {formatMoney(overpaid, currencyCode)}
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                  {((exp.splitType === "exact" && exp.items) ||
                                    extra) && (
                                    <div className="pl-11 w-full flex flex-col gap-1 mt-2">
                                      {exp.splitType === "exact" &&
                                        exp.items && (
                                          <>
                                            {exp.items
                                              .filter((i) =>
                                                i.assignedTo.includes(memberId),
                                              )
                                              .map((i) => {
                                                const userShares =
                                                  i.assignedTo.filter(
                                                    (id) => id === memberId,
                                                  ).length;
                                                const totalShares =
                                                  i.assignedTo.length;
                                                const myBaseShare =
                                                  (i.price / totalShares) *
                                                  userShares;
                                                const shareText =
                                                  totalShares > 1
                                                    ? ` (${userShares}/${totalShares})`
                                                    : "";
                                                return (
                                                  <span
                                                    key={i.id}
                                                    className="text-[11px] font-bold text-stone-400 leading-tight flex justify-between gap-3 items-center"
                                                  >
                                                    <span className="truncate flex items-center gap-1.5 min-w-0">
                                                      <span className="truncate">
                                                        ↳ {i.name}
                                                      </span>
                                                      {totalShares > 1 && (
                                                        <span className="text-[9px] font-black text-stone-500 bg-stone-100 border border-stone-200/60 px-1.5 py-0.5 rounded-md shrink-0 tabular-nums leading-none">
                                                          {userShares}/
                                                          {totalShares}
                                                        </span>
                                                      )}
                                                    </span>
                                                    <span className="shrink-0 text-stone-300">
                                                      {currencySymbol}
                                                      {formatMoney(
                                                        myBaseShare,
                                                        currencyCode,
                                                      )}
                                                    </span>
                                                  </span>
                                                );
                                              })}
                                            {Math.abs(difference) > 0 &&
                                              Math.abs(memberDiffShare) >=
                                                0.5 && (
                                                <span
                                                  className={`text-[11px] font-bold leading-tight flex justify-between gap-3 ${difference > 0 ? "text-amber-500/80" : "text-emerald-500/80"}`}
                                                >
                                                  <span className="truncate">
                                                    ↳{" "}
                                                    {difference > 0
                                                      ? "tax & tip"
                                                      : "global discount"}
                                                  </span>
                                                  <span className="shrink-0">
                                                    {memberDiffShare > 0
                                                      ? "+"
                                                      : "-"}
                                                    {currencySymbol}
                                                    {formatMoney(
                                                      Math.abs(memberDiffShare),
                                                      currencyCode,
                                                    )}
                                                  </span>
                                                </span>
                                              )}
                                          </>
                                        )}
                                      {extra ? (
                                        exp.splitType === "adjustment" ? (
                                          <>
                                            <span className="text-[11px] font-bold text-stone-400 leading-tight flex justify-between gap-3 mt-1">
                                              <span className="truncate">
                                                ↳ debt after split
                                              </span>
                                              <span className="shrink-0 text-stone-300">
                                                {currencySymbol}
                                                {formatMoney(
                                                  amount - extra,
                                                  currencyCode,
                                                )}
                                              </span>
                                            </span>
                                            <span className="text-[11px] font-bold text-amber-500/80 leading-tight flex justify-between gap-3">
                                              <span className="truncate">
                                                <span className="text-amber-400/50 mr-1.5">
                                                  ↳
                                                </span>
                                                adjusted bill
                                              </span>
                                              <span className="shrink-0 text-amber-500">
                                                +{currencySymbol}
                                                {formatMoney(
                                                  extra,
                                                  currencyCode,
                                                )}
                                              </span>
                                            </span>
                                          </>
                                        ) : (
                                          <span className="text-[11px] font-bold text-amber-500/80 leading-tight flex justify-between gap-3 mt-1">
                                            <span className="truncate">
                                              <span className="text-amber-400/50 mr-1.5">
                                                ↳
                                              </span>
                                              extra adjustment
                                            </span>
                                            <span className="shrink-0 text-amber-500">
                                              +{currencySymbol}
                                              {formatMoney(extra, currencyCode)}
                                            </span>
                                          </span>
                                        )
                                      ) : null}
                                    </div>
                                  )}
                                </div>
                              );
                            },
                          )}
                        </div>
                        </div>
                    </div>

                    <div className="px-5 pt-3 pb-8 sm:pb-5 bg-white border-t-2 border-stone-100">
                        <div className="flex gap-2 sm:gap-3">
                          {canEdit ? (
                            <>
                              <button
                                onClick={() =>
                                  router.push(`/expense/${exp.id}`)
                                }
                                aria-label="share expense"
                                className="w-12 sm:w-14 shrink-0 flex items-center justify-center bg-white border-2 border-stone-200 text-stone-500 hover:border-emerald-400 hover:text-emerald-500 rounded-2xl transition-all active:scale-95 shadow-sm"
                              >
                                <svg
                                  className="w-5 h-5 sm:w-6 sm:h-6"
                                  fill="none"
                                  stroke="currentColor"
                                  viewBox="0 0 24 24"
                                  aria-hidden="true"
                                >
                                  <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    strokeWidth={2.5}
                                    d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z"
                                  />
                                </svg>
                              </button>
                              <button
                                onClick={() => {
                                  setEditingExpense(exp);
                                  setExpandedExpenseId(null);
                                  setIsAddingExpense(true);
                                }}
                                className="flex-1 text-xs sm:text-sm font-bold py-3 sm:py-3.5 bg-white border-2 border-stone-200 text-stone-700 hover:border-stone-800 hover:bg-stone-800 hover:text-white rounded-2xl transition-all active:scale-95 shadow-sm"
                              >
                                ✏️ edit
                              </button>
                              <button
                                onClick={() => handleDeleteExpense(exp.id)}
                                className="flex-1 text-xs sm:text-sm font-bold py-3 sm:py-3.5 bg-white border-2 border-rose-100 text-rose-500 hover:border-rose-500 hover:bg-rose-500 hover:text-white rounded-2xl transition-all active:scale-95 shadow-sm"
                              >
                                🗑️ delete
                              </button>
                            </>
                          ) : (
                            <button
                              onClick={() => router.push(`/expense/${exp.id}`)}
                              className="flex-1 text-sm font-black py-3 sm:py-3.5 bg-emerald-500 text-white hover:bg-emerald-600 rounded-2xl transition-all active:scale-95 shadow-sm flex items-center justify-center gap-2"
                            >
                              <svg
                                className="w-5 h-5"
                                fill="none"
                                stroke="currentColor"
                                viewBox="0 0 24 24"
                                aria-hidden="true"
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  strokeWidth={2.5}
                                  d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z"
                                />
                              </svg>
                              share
                            </button>
                          )}
                        </div>
                    </div>
                  </div>
                </div>
              );
            })()}
        </section>

        {/* ledger */}
        {trip.expenses.length > 0 && (
          <section className="mt-14 mb-8 animate-in fade-in slide-in-from-bottom-4 duration-500 delay-300">
            <div className="flex justify-between items-end mb-4 px-1">
              <div className="flex items-center justify-between w-full">
                <h2 className="text-xl font-extrabold text-stone-800">
                  who pays who 🤝
                </h2>
                <button
                  onClick={() => setShowSettlementModal(true)}
                  className="text-xs font-bold px-4 py-2 bg-stone-100 text-stone-600 rounded-xl hover:bg-stone-200 hover:text-stone-800 transition-colors flex items-center gap-2 shadow-sm active:scale-95"
                >
                  verify my tab 🧾
                </button>
              </div>
            </div>

            {/* 3.2: before/after — the raw per-pair debts vs the simplified
                transfers, so people can see the shortcut isn't magic */}
            {rawDebts.length > 0 &&
              !(payments.length > 0 && settlements.length === 0) && (
              <div className="mb-4 bg-white border-2 border-stone-100 rounded-3xl p-3 shadow-sm">
                {payments.length === 0 && (
                <div
                  role="tablist"
                  aria-label="payment view"
                  className="relative grid grid-cols-2 bg-stone-100 rounded-2xl p-1"
                >
                  <div
                    className="absolute top-1 bottom-1 left-1 w-[calc(50%-0.25rem)] bg-white rounded-xl shadow-sm transition-transform duration-300 ease-out"
                    style={{
                      transform:
                        settleView === "after"
                          ? "translateX(100%)"
                          : "translateX(0)",
                    }}
                    aria-hidden="true"
                  ></div>
                  {(["before", "after"] as const).map((view) => (
                    <button
                      key={view}
                      role="tab"
                      aria-selected={settleView === view}
                      onClick={() => switchSettleView(view)}
                      className={`relative z-10 py-2 text-xs font-black rounded-xl transition-colors ${settleView === view ? "text-stone-800" : "text-stone-400 hover:text-stone-600"}`}
                    >
                      {view === "before" ? "before 🧾" : "simplified ✨"}
                    </button>
                  ))}
                </div>
                )}
                <div
                  className={`flex items-center gap-3 px-2 pb-1 ${payments.length === 0 ? "pt-3" : "pt-1"}`}
                >
                  <span
                    key={settleView}
                    className={`settle-pop text-3xl font-black tabular-nums leading-none ${settleView === "after" ? "text-emerald-600" : "text-stone-800"}`}
                  >
                    {shownPaymentCount}
                  </span>
                  <div className="flex flex-col min-w-0">
                    <span className="text-xs font-black text-stone-700">
                      {shownPaymentCount === 1 ? "transfer" : "transfers"}{" "}
                      {settleView === "before"
                        ? "if everyone pays back per bill"
                        : payments.length > 0
                          ? "left to settle"
                          : "after simplifying"}
                    </span>
                    {payments.length === 0 && (
                    <span className="text-[11px] font-bold text-stone-400">
                      {rawDebts.length > settlements.length
                        ? `${rawDebts.length} → ${settlements.length} · ${rawDebts.length - settlements.length} fewer transfer${rawDebts.length - settlements.length === 1 ? "" : "s"}, same totals`
                        : "already as simple as it gets"}
                    </span>
                    )}
                  </div>
                </div>
                {payments.length > 0 && (
                  <div className="px-2 pt-2 pb-1">
                    <div className="h-2 bg-stone-100 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-emerald-500 rounded-full transition-[width] duration-500 ease-out"
                        style={{ width: `${settledPct}%` }}
                      ></div>
                    </div>
                    <p className="text-[11px] font-bold text-stone-400 mt-1.5">
                      <span className="text-emerald-600 font-black">
                        {currencySymbol}
                        {formatMoney(paymentsTotal, currencyCode)} paid back
                      </span>{" "}
                      · {currencySymbol}
                      {formatMoney(outstandingTotal, currencyCode)} to go
                    </p>
                  </div>
                )}
              </div>
            )}

            {/* who pays who */}
            {(settleView === "before" ? rawDebts : settlements).length === 0 ? (
              <div className="bg-emerald-50 border-2 border-emerald-200 rounded-3xl p-6 text-center transform hover:rotate-1 transition-transform">
                <div className="text-4xl mb-2" aria-hidden="true">
                  ⚖️
                </div>
                <span className="text-emerald-800 font-extrabold text-base">
                  {payments.length > 0
                    ? "everyone's settled up! 🎉"
                    : "everything is perfectly balanced!"}
                </span>
                <p className="text-emerald-600 font-bold text-xs mt-1">
                  {payments.length > 0
                    ? "every transfer is ticked off. add a bill later and whatever's new shows up here."
                    : rawDebts.length > 0
                      ? "the debts cancel each other out, so no one pays anyone."
                      : "no one owes anyone a dime."}
                </p>
              </div>
            ) : settleView === "before" ? (
              <div key="before" className="space-y-2" role="tabpanel">
                {rawDebts.map((debt, index) => (
                  <div
                    key={`${debt.from.id}>${debt.to.id}`}
                    className={`${settlePhase === "out" ? "settle-row-out" : "settle-row-in"} flex items-center gap-3 px-4 py-3 bg-white border-2 border-stone-100 rounded-2xl`}
                    style={{
                      animationDelay: `${Math.min(index, 12) * (settlePhase === "out" ? 18 : 35)}ms`,
                    }}
                  >
                    <div
                      className={`w-8 h-8 shrink-0 rounded-full flex items-center justify-center text-[11px] font-black border ${getAvatarColor(debt.from.name)}`}
                      aria-hidden="true"
                    >
                      {getInitials(debt.from.name)}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-extrabold text-stone-800 truncate">
                        {debt.from.name}{" "}
                        <span className="text-stone-400 font-bold">→</span>{" "}
                        {debt.to.name}
                      </p>
                      <p className="text-[11px] font-bold text-stone-400">
                        {debt.billCount === 0
                          ? "refund · paid more than owed"
                          : `from ${debt.billCount} ${debt.billCount === 1 ? "bill" : "bills"}`}
                      </p>
                    </div>
                    <span className="shrink-0 text-sm font-black text-stone-700 tabular-nums">
                      {currencySymbol}
                      {formatMoney(debt.amount, currencyCode)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div key="after" className="space-y-4 relative" role="tabpanel">
                <div
                  className="absolute left-6 top-6 bottom-6 w-1 bg-stone-200 rounded-full z-0"
                  aria-hidden="true"
                ></div>
                {settlements.map((settlement, index) => {
                  const pairKey = `${settlement.from.id}>${settlement.to.id}`;
                  const progress = debtProgress(settlement.from.id);
                  const hasPaidSome = progress.paidSoFar >= 0.5;
                  // they were paid more than they're owed (a bill shrank or
                  // went away after someone paid them) — this row is a refund
                  const isRefund = progress.paidSoFar <= -0.5;
                  const isPaying = payingKey === pairKey;
                  return (
                  <div
                    key={pairKey}
                    className={`${settlePhase === "out" ? "settle-row-out" : "settle-row-in"} relative z-10 flex flex-col`}
                    style={{
                      animationDelay: `${Math.min(index, 12) * (settlePhase === "out" ? 18 : 60)}ms`,
                    }}
                  >
                    <div className="flex justify-between items-center p-4 sm:p-5 bg-stone-900 text-white rounded-4xl shadow-xl shadow-stone-900/10 hover:-translate-y-1 transition-all text-left w-full gap-2 relative z-20 group">
                      <div className="flex items-center gap-2 sm:gap-4 flex-1 min-w-0">
                        <div
                          className={`w-8 h-8 sm:w-10 sm:h-10 shrink-0 rounded-full flex items-center justify-center text-xs sm:text-sm font-black border-2 border-white ${getAvatarColor(settlement.from.name)}`}
                          aria-hidden="true"
                        >
                          {getInitials(settlement.from.name)}
                        </div>
                        <div className="flex flex-col min-w-0">
                          <span className="font-extrabold text-base sm:text-lg truncate">
                            {settlement.from.name}
                          </span>
                          <span className="text-stone-400 font-bold text-[9px] sm:text-xs tracking-widest uppercase">
                            pays
                          </span>
                        </div>
                      </div>

                      {/* the amount never truncates — the names give way instead */}
                      <div className="flex items-center gap-2 sm:gap-4 text-right shrink-0 justify-end">
                        <div className="flex flex-col items-end">
                          <span className="font-extrabold text-base sm:text-lg text-emerald-400 whitespace-nowrap tabular-nums">
                            {currencySymbol}
                            {formatMoney(settlement.amount, currencyCode)}
                          </span>
                          <span className="text-stone-400 font-bold text-[9px] sm:text-xs tracking-widest uppercase truncate max-w-28 sm:max-w-40">
                            to {settlement.to.name}
                          </span>
                        </div>
                        <div
                          className={`w-8 h-8 sm:w-10 sm:h-10 shrink-0 rounded-full flex items-center justify-center text-xs sm:text-sm font-black border-2 border-white ${getAvatarColor(settlement.to.name)}`}
                          aria-hidden="true"
                        >
                          {getInitials(settlement.to.name)}
                        </div>
                      </div>
                    </div>
                    {(canEdit || hasPaidSome) && (
                      <div className="mx-4 -mt-3 pt-5 pb-2.5 px-3 bg-white border-2 border-t-0 border-stone-100 rounded-b-3xl relative z-10">
                        {isPaying ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              confirmPay(
                                settlement.from.id,
                                settlement.to.id,
                                settlement.amount,
                              );
                            }}
                            className="flex flex-col gap-2"
                          >
                            <span className="text-[11px] font-bold text-stone-500">
                              how much did {settlement.from.name} send?
                            </span>
                            <div className="flex items-center gap-2">
                              <div className="flex-1 min-w-0 flex items-center gap-1.5 bg-stone-50 border-2 border-stone-200 focus-within:border-emerald-400 rounded-xl px-3 py-1.5">
                                <span className="text-xs font-black text-stone-400">
                                  {currencySymbol}
                                </span>
                                <input
                                  type="text"
                                  inputMode="decimal"
                                  autoFocus
                                  value={payAmount}
                                  onChange={(e) =>
                                    setPayAmount(
                                      formatNumberInput(e.target.value),
                                    )
                                  }
                                  aria-label={`amount ${settlement.from.name} paid ${settlement.to.name}`}
                                  className="w-full min-w-0 bg-transparent text-sm font-black text-stone-800 tabular-nums focus:outline-none"
                                />
                              </div>
                              <button
                                type="button"
                                onClick={() => setPayingKey(null)}
                                className="text-[11px] font-bold px-3 py-2 rounded-lg text-stone-500 hover:bg-stone-100 transition-colors"
                              >
                                cancel
                              </button>
                              <button
                                type="submit"
                                disabled={parseFormattedNumber(payAmount) <= 0}
                                className="text-[11px] font-black px-3 py-2 rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40 transition-colors active:scale-95"
                              >
                                save
                              </button>
                            </div>
                          </form>
                        ) : (
                          <div className="flex items-center justify-between gap-3">
                            <div className="flex flex-col min-w-0">
                              <span className="text-[11px] font-bold text-stone-500 truncate">
                                {hasPaidSome
                                  ? `${settlement.from.name} already paid ${currencySymbol}${formatMoney(progress.paidSoFar, currencyCode)} · ${progress.billsSince > 0 ? `${progress.billsSince} new ${progress.billsSince === 1 ? "bill" : "bills"} since` : "this is the rest"}`
                                  : isRefund
                                    ? `refund · ${settlement.from.name} was paid more than they're owed`
                                    : canEdit
                                      ? `did ${settlement.from.name} send it?`
                                      : "not paid yet"}
                              </span>
                              {canEdit && (
                                <button
                                  onClick={() =>
                                    openPay(pairKey, settlement.amount)
                                  }
                                  className="self-start text-[10px] font-bold text-stone-400 underline decoration-dotted underline-offset-2 hover:text-stone-600 transition-colors"
                                >
                                  paid a different amount?
                                </button>
                              )}
                            </div>
                            {canEdit && (
                              <button
                                onClick={() =>
                                  recordPayment(tripId, {
                                    from: settlement.from.id,
                                    to: settlement.to.id,
                                    amount: settlement.amount,
                                  })
                                }
                                aria-label={`mark ${settlement.from.name}'s transfer to ${settlement.to.name} paid`}
                                className="shrink-0 text-[11px] font-black px-3.5 py-2 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 transition-colors active:scale-95"
                              >
                                ✓ mark paid
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  );
                })}
              </div>
            )}

            {/* 3.5: ticked-off transfers sit right under what's left, so a
                marked row visibly moves here instead of just vanishing */}
            {payments.length > 0 && (
              <div className="mt-5">
                <div className="flex items-center justify-between px-1 mb-2">
                  <span className="text-[11px] font-black text-stone-400 uppercase tracking-widest">
                    paid ✓
                  </span>
                  <span className="text-[11px] font-bold text-stone-400 tabular-nums">
                    {payments.length}
                  </span>
                </div>
                <div className="bg-stone-50 border-2 border-stone-100 rounded-3xl divide-y divide-stone-100 overflow-hidden">
                  {payments.map((p) => {
                    const bill = p.expenseId
                      ? trip.expenses.find((e) => e.id === p.expenseId)
                      : undefined;
                    return (
                      <div
                        key={p.id}
                        className={`flex items-center gap-3 px-4 py-3 ${freshPaymentIds.has(p.id) ? "settle-row-in" : ""}`}
                      >
                        <div
                          className="shrink-0 w-7 h-7 rounded-full bg-emerald-500 text-white flex items-center justify-center text-xs font-black"
                          aria-hidden="true"
                        >
                          ✓
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-extrabold text-stone-600 truncate">
                            {getMemberName(p.from)}{" "}
                            <span className="text-stone-400 font-bold">
                              paid
                            </span>{" "}
                            {getMemberName(p.to)}
                          </p>
                          <p className="text-[11px] font-bold text-stone-400 truncate">
                            {timeAgo(p.paidAt)}
                            {bill ? ` · for ${bill.title}` : ""}
                          </p>
                        </div>
                        <span className="shrink-0 text-sm font-black text-emerald-600 tabular-nums">
                          {currencySymbol}
                          {formatMoney(p.amount, currencyCode)}
                        </span>
                        {canEdit && (
                          <button
                            onClick={() => deletePayment(tripId, p.id)}
                            aria-label={`undo ${getMemberName(p.from)}'s payment to ${getMemberName(p.to)}`}
                            className="shrink-0 text-[11px] font-bold px-2 py-1 rounded-lg text-stone-400 hover:text-rose-600 hover:bg-rose-50 transition-colors"
                          >
                            undo
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="mt-8">
              <button
                onClick={() => setShowLedger(!showLedger)}
                aria-expanded={showLedger}
                className="w-full py-4 bg-white border-2 border-stone-200 rounded-2xl text-sm font-extrabold text-stone-600 hover:bg-stone-50 hover:border-stone-300 transition-all shadow-sm active:scale-[0.98]"
              >
                {showLedger ? "hide ledger details ↑" : "show ledger details ↓"}
              </button>

              {showLedger && (
                <div className="mt-4 space-y-2 animate-in fade-in slide-in-from-top-2 duration-300">
                  {trip.members.map((member) => {
                    const details = memberDetails[member.id];
                    if (
                      !details ||
                      (details.totalPaid === 0 && details.totalOwed === 0)
                    )
                      return null;

                    const net = details.totalPaid - details.totalOwed;
                    const isExpanded = expandedLedgerMemberId === member.id;
                    const showSettled = settledRevealed.has(member.id);

                    const activeOwedItems = details.owedItems.filter(
                      (i) => !i.isSettled,
                    );
                    const settledOwedItems = details.owedItems.filter(
                      (i) => i.isSettled,
                    );

                    return (
                      <div
                        key={member.id}
                        className="bg-white border-2 border-stone-100 rounded-2xl overflow-hidden hover:border-stone-200 transition-colors"
                      >
                        {/* compact header — always visible */}
                        <button
                          onClick={() =>
                            setExpandedLedgerMemberId(
                              isExpanded ? null : member.id,
                            )
                          }
                          aria-expanded={isExpanded}
                          className="w-full flex items-center justify-between p-4 text-left active:bg-stone-50 transition-colors gap-3"
                        >
                          <div className="flex items-center gap-3 min-w-0 flex-1">
                            <div
                              className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 text-xs font-black border ${getAvatarColor(member.name)}`}
                              aria-hidden="true"
                            >
                              {getInitials(member.name)}
                            </div>
                            <div className="flex flex-col min-w-0">
                              <span className="font-extrabold text-stone-800 truncate text-base">
                                {member.name}
                              </span>
                              <span className="text-[11px] font-medium text-stone-400 truncate">
                                paid {currencySymbol}
                                {formatMoney(details.totalPaid, currencyCode)} ·
                                consumed {currencySymbol}
                                {formatMoney(details.totalOwed, currencyCode)}
                              </span>
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span
                              className={`text-[11px] font-black px-2.5 py-1 rounded-lg uppercase tracking-wider border ${
                                net > 0
                                  ? "bg-emerald-50 text-emerald-600 border-emerald-100"
                                  : net < 0
                                    ? "bg-rose-50 text-rose-600 border-rose-100"
                                    : "bg-stone-50 text-stone-400 border-stone-100"
                              }`}
                            >
                              {net > 0 ? "+" : net < 0 ? "−" : ""}
                              {currencySymbol}
                              {formatMoney(Math.abs(net), currencyCode)}
                            </span>
                            <span
                              className={`w-6 h-6 flex items-center justify-center rounded-full transition-transform duration-300 ${isExpanded ? "rotate-180 bg-stone-100 text-stone-600" : "text-stone-400"}`}
                              aria-hidden="true"
                            >
                              <svg
                                className="w-3 h-3"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth={3}
                                viewBox="0 0 24 24"
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  d="M19 9l-7 7-7-7"
                                />
                              </svg>
                            </span>
                          </div>
                        </button>

                        {/* expanded body */}
                        {isExpanded &&
                          (() => {
                            const showSettled = settledRevealed.has(member.id);

                            const renderOwedDetail = (
                              item: RichOwedItem | RichPaidItem,
                            ) => {
                              const itemRows = item.itemRows || [];
                              const callouts = item.callouts || [];
                              const hasItems = itemRows.length > 0;
                              const hasCallouts = callouts.length > 0;
                              const subtotal =
                                item.baseAmount ??
                                itemRows.reduce((s, r) => s + r.price, 0);

                              return (
                                <>
                                  {/* metadata row: date · bill · paid by · split N */}
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] font-bold mb-2.5">
                                    {item.expenseDate && (
                                      <span className="text-stone-400 uppercase tracking-widest font-black">
                                        {formatDisplayDateTime(
                                          item.expenseDate,
                                        )}
                                      </span>
                                    )}
                                    {item.totalExpense && (
                                      <>
                                        <span
                                          className="text-stone-300"
                                          aria-hidden="true"
                                        >
                                          ·
                                        </span>
                                        <span className="text-stone-400">
                                          bill{" "}
                                          <span className="text-stone-600 tabular-nums">
                                            {currencySymbol}
                                            {formatMoney(
                                              item.totalExpense,
                                              currencyCode,
                                            )}
                                          </span>
                                        </span>
                                      </>
                                    )}
                                  </div>

                                  {item.paidByList &&
                                    item.paidByList.length > 0 && (
                                      <div className="text-[10px] font-bold text-stone-500 flex items-center gap-1 flex-wrap mb-2.5">
                                        <span className="text-stone-400">
                                          paid by
                                        </span>
                                        {item.paidByList.map((p, i) => (
                                          <span
                                            key={i}
                                            className="flex items-center gap-1"
                                          >
                                            <span className="text-stone-700 font-black">
                                              {p.name}
                                            </span>
                                            {item.paidByList!.length > 1 && (
                                              <span className="text-stone-400 tabular-nums">
                                                ({currencySymbol}
                                                {formatMoney(
                                                  p.amount,
                                                  currencyCode,
                                                )}
                                                )
                                              </span>
                                            )}
                                            {i <
                                              item.paidByList!.length - 1 && (
                                              <span className="text-stone-300">
                                                +
                                              </span>
                                            )}
                                          </span>
                                        ))}
                                        {item.memberCount && (
                                          <>
                                            <span
                                              className="text-stone-300"
                                              aria-hidden="true"
                                            >
                                              ·
                                            </span>
                                            <span className="text-stone-400">
                                              split {item.memberCount} ways
                                            </span>
                                            {item.weightShare && (
                                              <span className="text-[9px] font-black text-stone-500 bg-stone-100 border border-stone-200/60 px-1.5 py-0.5 rounded-md tabular-nums leading-none">
                                                {item.weightShare} share
                                              </span>
                                            )}
                                          </>
                                        )}
                                      </div>
                                    )}

                                  {hasItems && (
                                    <div className="space-y-1 mb-2">
                                      {itemRows.map((row, rIdx) => (
                                        <div
                                          key={`row-${rIdx}`}
                                          className="flex items-center justify-between gap-2 text-xs"
                                        >
                                          <div className="flex items-center gap-1.5 min-w-0 flex-1">
                                            <span className="text-stone-700 font-bold truncate">
                                              {row.name}
                                            </span>
                                            {row.share && (
                                              <span className="text-[9px] font-black text-stone-500 bg-stone-100 border border-stone-200/60 px-1.5 py-0.5 rounded-md shrink-0 tabular-nums leading-none">
                                                {row.share}
                                              </span>
                                            )}
                                          </div>
                                          <span className="text-stone-700 font-bold shrink-0 tabular-nums">
                                            {currencySymbol}
                                            {formatMoney(
                                              row.price,
                                              currencyCode,
                                            )}
                                          </span>
                                        </div>
                                      ))}
                                    </div>
                                  )}

                                  {hasItems && hasCallouts && (
                                    <div className="flex justify-between items-center pt-2 mt-1 border-t border-dashed border-stone-200 text-[11px] font-black text-stone-500 uppercase tracking-wider">
                                      <span>subtotal</span>
                                      <span className="tabular-nums">
                                        {currencySymbol}
                                        {formatMoney(subtotal, currencyCode)}
                                      </span>
                                    </div>
                                  )}

                                  {hasCallouts && (
                                    <div className="space-y-1 mt-1.5">
                                      {callouts.map((c, cIdx) => {
                                        const isPositive = c.amount > 0;
                                        const palette =
                                          c.kind === "discount"
                                            ? "text-emerald-600"
                                            : c.kind === "tax"
                                              ? "text-amber-600"
                                              : "text-stone-600";
                                        return (
                                          <div
                                            key={`callout-${cIdx}`}
                                            className={`flex justify-between items-center text-[11px] font-bold ${palette}`}
                                          >
                                            <span className="flex items-center gap-1.5">
                                              <span aria-hidden="true">+</span>
                                              <span>{c.label}</span>
                                            </span>
                                            <span className="font-black tabular-nums">
                                              {isPositive ? "+" : "−"}
                                              {currencySymbol}
                                              {formatMoney(
                                                Math.abs(c.amount),
                                                currencyCode,
                                              )}
                                            </span>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}

                                  {!hasItems && !hasCallouts && (
                                    <div className="text-[10px] font-bold text-stone-400 italic">
                                      no further breakdown — this expense was
                                      split equally without line items.
                                    </div>
                                  )}
                                </>
                              );
                            };

                            const renderPaidDetail = (item: RichPaidItem) => {
                              if (item.isNegative) {
                                return (
                                  <div className="text-[11px] font-bold text-stone-500">
                                    {item.fromName ? (
                                      <>
                                        <span className="text-stone-700 font-black">
                                          {item.fromName}
                                        </span>{" "}
                                        paid you back.
                                      </>
                                    ) : (
                                      "received cash back."
                                    )}
                                  </div>
                                );
                              }
                              if (item.isSettledCredit) {
                                return (
                                  <>
                                    <div className="text-[10px] font-bold text-stone-400 mb-2.5">
                                      you settled this debt for{" "}
                                      <span className="text-stone-600 font-black">
                                        {item.originalTitle}
                                      </span>
                                    </div>
                                    {renderOwedDetail(item)}
                                  </>
                                );
                              }
                              return (
                                <>
                                  {item.expenseDate && (
                                    <div className="text-[10px] font-black text-stone-400 uppercase tracking-widest mb-2">
                                      {formatDisplayDateTime(item.expenseDate)}
                                    </div>
                                  )}
                                  <div className="space-y-1.5 text-[11px] font-bold">
                                    {item.totalExpense && (
                                      <div className="flex justify-between text-stone-500">
                                        <span>full bill</span>
                                        <span className="text-stone-700 tabular-nums">
                                          {currencySymbol}
                                          {formatMoney(
                                            item.totalExpense,
                                            currencyCode,
                                          )}
                                        </span>
                                      </div>
                                    )}
                                    {item.totalExpense &&
                                      item.totalExpense > 0 && (
                                        <div className="flex justify-between text-stone-500">
                                          <span>your share</span>
                                          <span className="text-stone-700 tabular-nums">
                                            {Math.round(
                                              (item.amount /
                                                item.totalExpense) *
                                                100,
                                            )}
                                            %
                                          </span>
                                        </div>
                                      )}
                                    {item.payerCount && item.payerCount > 1 && (
                                      <div className="flex justify-between text-stone-500">
                                        <span>co-payers</span>
                                        <span className="text-stone-700">
                                          split with {item.payerCount - 1} other
                                          {item.payerCount > 2 ? "s" : ""}
                                        </span>
                                      </div>
                                    )}
                                  </div>
                                </>
                              );
                            };

                            return (
                              <div className="border-t border-stone-100 bg-stone-50/40 px-3 py-5 space-y-5 animate-in fade-in slide-in-from-top-1 duration-200">
                                {/* PAID UPFRONT */}
                                {details.paidItems.length > 0 && (
                                  <div>
                                    <div className="flex items-baseline justify-between mb-2.5 px-1">
                                      <div className="flex items-baseline gap-2">
                                        <span className="text-[10px] font-black text-emerald-700 uppercase tracking-widest">
                                          💳 paid so far
                                        </span>
                                        <span className="text-[10px] font-black text-stone-300 tabular-nums">
                                          {details.paidItems.length}
                                        </span>
                                      </div>
                                      <span className="text-[10px] font-black text-emerald-700 tabular-nums">
                                        {currencySymbol}
                                        {formatMoney(
                                          details.totalPaid,
                                          currencyCode,
                                        )}
                                      </span>
                                    </div>
                                    <div className="bg-white border border-stone-200/70 rounded-xl overflow-hidden">
                                      {details.paidItems.map((item, idx) => {
                                        const itemKey = `${member.id}:paid:${idx}`;
                                        const isItemExpanded =
                                          expandedLedgerItemKey === itemKey;
                                        return (
                                          <div
                                            key={`paid-${idx}`}
                                            className={`${idx > 0 ? "border-t border-stone-100" : ""} ${isItemExpanded ? "bg-stone-50/40" : ""}`}
                                          >
                                            <button
                                              onClick={() =>
                                                setExpandedLedgerItemKey(
                                                  isItemExpanded
                                                    ? null
                                                    : itemKey,
                                                )
                                              }
                                              aria-expanded={isItemExpanded}
                                              className="w-full flex justify-between items-center gap-3 px-3 py-2 text-left active:bg-stone-100/60 transition-colors"
                                            >
                                              <span
                                                className={`flex-1 leading-tight text-[13px] truncate ${item.isNegative ? "text-stone-400 italic font-semibold" : "text-stone-700 font-bold"}`}
                                              >
                                                {item.title}
                                              </span>
                                              <div className="flex items-center gap-1.5 shrink-0">
                                                <span
                                                  className={`font-black tabular-nums text-[13px] ${item.isNegative ? "text-rose-500" : "text-emerald-700"}`}
                                                >
                                                  {item.isNegative ? "−" : "+"}
                                                  {currencySymbol}
                                                  {formatMoney(
                                                    Math.abs(item.amount),
                                                    currencyCode,
                                                  )}
                                                </span>
                                                <svg
                                                  className={`w-3 h-3 text-stone-300 transition-transform duration-200 ${isItemExpanded ? "rotate-180" : ""}`}
                                                  fill="none"
                                                  stroke="currentColor"
                                                  strokeWidth={3}
                                                  viewBox="0 0 24 24"
                                                  aria-hidden="true"
                                                >
                                                  <path
                                                    strokeLinecap="round"
                                                    strokeLinejoin="round"
                                                    d="M19 9l-7 7-7-7"
                                                  />
                                                </svg>
                                              </div>
                                            </button>
                                            {isItemExpanded && (
                                              <div className="px-3 pb-3 pt-1 animate-in slide-in-from-top-1 duration-150">
                                                {renderPaidDetail(item)}
                                              </div>
                                            )}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </div>
                                )}

                                {/* CONSUMED — active */}
                                {activeOwedItems.length > 0 && (
                                  <div>
                                    <div className="flex items-baseline justify-between mb-2.5 px-1">
                                      <div className="flex items-baseline gap-2">
                                        <span className="text-[10px] font-black text-stone-700 uppercase tracking-widest">
                                          🍕 consumed
                                        </span>
                                        <span className="text-[10px] font-black text-stone-300 tabular-nums">
                                          {activeOwedItems.length}
                                        </span>
                                      </div>
                                      <span className="text-[10px] font-black text-stone-700 tabular-nums">
                                        {currencySymbol}
                                        {formatMoney(
                                          details.totalOwed,
                                          currencyCode,
                                        )}
                                      </span>
                                    </div>
                                    <div className="bg-white border border-stone-200/70 rounded-xl overflow-hidden">
                                      {activeOwedItems.map((item, idx) => {
                                        const itemKey = `${member.id}:owed:${idx}`;
                                        const isItemExpanded =
                                          expandedLedgerItemKey === itemKey;
                                        return (
                                          <div
                                            key={`owed-${idx}`}
                                            className={`${idx > 0 ? "border-t border-stone-100" : ""} ${isItemExpanded ? "bg-stone-50/40" : ""}`}
                                          >
                                            <button
                                              onClick={() =>
                                                setExpandedLedgerItemKey(
                                                  isItemExpanded
                                                    ? null
                                                    : itemKey,
                                                )
                                              }
                                              aria-expanded={isItemExpanded}
                                              className="w-full flex justify-between items-center gap-3 px-3 py-2 text-left active:bg-stone-100/60 transition-colors"
                                            >
                                              <span className="flex-1 leading-tight text-[13px] truncate text-stone-700 font-bold">
                                                {item.title}
                                              </span>
                                              <div className="flex items-center gap-1.5 shrink-0">
                                                <span className="font-black tabular-nums text-[13px] text-stone-800">
                                                  {currencySymbol}
                                                  {formatMoney(
                                                    item.amount,
                                                    currencyCode,
                                                  )}
                                                </span>
                                                <svg
                                                  className={`w-3 h-3 text-stone-300 transition-transform duration-200 ${isItemExpanded ? "rotate-180" : ""}`}
                                                  fill="none"
                                                  stroke="currentColor"
                                                  strokeWidth={3}
                                                  viewBox="0 0 24 24"
                                                  aria-hidden="true"
                                                >
                                                  <path
                                                    strokeLinecap="round"
                                                    strokeLinejoin="round"
                                                    d="M19 9l-7 7-7-7"
                                                  />
                                                </svg>
                                              </div>
                                            </button>
                                            {isItemExpanded && (
                                              <div className="px-3 pb-3 pt-1 animate-in slide-in-from-top-1 duration-150">
                                                {renderOwedDetail(item)}
                                              </div>
                                            )}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </div>
                                )}

                                {/* SETTLED */}
                                {settledOwedItems.length > 0 && (
                                  <div>
                                    {!showSettled ? (
                                      <button
                                        onClick={() =>
                                          setSettledRevealed((prev) => {
                                            const next = new Set(prev);
                                            next.add(member.id);
                                            return next;
                                          })
                                        }
                                        className="w-full flex items-center justify-between gap-2 text-[10px] font-black text-stone-400 hover:text-stone-700 hover:bg-stone-100 transition-colors py-2.5 px-3 rounded-xl uppercase tracking-widest border border-dashed border-stone-200"
                                      >
                                        <span className="flex items-center gap-2">
                                          <span aria-hidden="true">✓</span>
                                          {settledOwedItems.length} settled item
                                          {settledOwedItems.length !== 1
                                            ? "s"
                                            : ""}
                                        </span>
                                        <span aria-hidden="true">show →</span>
                                      </button>
                                    ) : (
                                      <div>
                                        <div className="flex justify-between items-baseline mb-2.5 px-1">
                                          <div className="flex items-baseline gap-2">
                                            <span className="text-[10px] font-black text-stone-400 uppercase tracking-widest">
                                              ✓ settled
                                            </span>
                                            <span className="text-[10px] font-black text-stone-300 tabular-nums">
                                              {settledOwedItems.length}
                                            </span>
                                          </div>
                                          <button
                                            onClick={() =>
                                              setSettledRevealed((prev) => {
                                                const next = new Set(prev);
                                                next.delete(member.id);
                                                return next;
                                              })
                                            }
                                            className="text-[10px] font-black text-stone-400 hover:text-stone-700 uppercase tracking-widest transition-colors"
                                          >
                                            hide
                                          </button>
                                        </div>
                                        <div className="bg-white border border-stone-200/70 rounded-xl overflow-hidden opacity-70">
                                          {settledOwedItems.map((item, idx) => {
                                            const itemKey = `${member.id}:settled:${idx}`;
                                            const isItemExpanded =
                                              expandedLedgerItemKey === itemKey;
                                            return (
                                              <div
                                                key={`settled-${idx}`}
                                                className={`${idx > 0 ? "border-t border-stone-100" : ""} ${isItemExpanded ? "bg-stone-50/40" : ""}`}
                                              >
                                                <button
                                                  onClick={() =>
                                                    setExpandedLedgerItemKey(
                                                      isItemExpanded
                                                        ? null
                                                        : itemKey,
                                                    )
                                                  }
                                                  aria-expanded={isItemExpanded}
                                                  className="w-full flex justify-between items-center gap-3 px-3 py-2 text-left active:bg-stone-100/60 transition-colors"
                                                >
                                                  <span className="flex-1 leading-tight text-[13px] truncate text-stone-600 font-bold line-through decoration-stone-400">
                                                    {item.title}
                                                  </span>
                                                  <div className="flex items-center gap-1.5 shrink-0">
                                                    <span className="font-black tabular-nums text-[13px] text-stone-500 line-through">
                                                      {currencySymbol}
                                                      {formatMoney(
                                                        item.amount,
                                                        currencyCode,
                                                      )}
                                                    </span>
                                                    <svg
                                                      className={`w-3 h-3 text-stone-300 transition-transform duration-200 ${isItemExpanded ? "rotate-180" : ""}`}
                                                      fill="none"
                                                      stroke="currentColor"
                                                      strokeWidth={3}
                                                      viewBox="0 0 24 24"
                                                      aria-hidden="true"
                                                    >
                                                      <path
                                                        strokeLinecap="round"
                                                        strokeLinejoin="round"
                                                        d="M19 9l-7 7-7-7"
                                                      />
                                                    </svg>
                                                  </div>
                                                </button>
                                                {isItemExpanded && (
                                                  <div className="px-3 pb-3 pt-1 animate-in slide-in-from-top-1 duration-150 not-prose">
                                                    {renderOwedDetail(item)}
                                                  </div>
                                                )}
                                              </div>
                                            );
                                          })}
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        )}
          </div>
          {/* /right column */}
        </div>
      </div>

      <input
        type="file"
        accept="image/*"
        ref={fileInputRef}
        onChange={handleFileUpload}
        className="hidden"
        aria-hidden="true"
      />

      {/* 🔥 U15: subtle FAB stack — scan and manual now share visual weight */}
      {!isAddingExpense && canEdit && (
        <div className="fixed bottom-8 right-8 lg:bottom-12 lg:right-12 flex flex-col gap-3 z-40 items-end animate-in slide-in-from-bottom-8 duration-500">
          <button
            onClick={() => {
              if (trip.members.length === 0) {
                showAlert(
                  "you need to add some friends to the tab first!",
                  "lonely trip? 🧍",
                );
              } else {
                setShowScanner(true);
              }
            }}
            disabled={scanStage !== "idle"}
            aria-label="scan receipt"
            className="flex items-center gap-2 pl-5 pr-2 py-2 bg-white border-2 border-stone-200 text-stone-700 rounded-full shadow-sm hover:border-emerald-300 hover:text-emerald-700 active:scale-95 transition-all disabled:opacity-50 disabled:active:scale-100"
          >
            <span className="text-[11px] font-black tracking-widest uppercase">
              scan
            </span>
            <div
              className="w-9 h-9 rounded-full bg-stone-100 flex items-center justify-center text-stone-500"
              aria-hidden="true"
            >
              <svg
                className="w-4 h-4"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2.5}
                  d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"
                />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2.5}
                  d="M15 13a3 3 0 11-6 0 3 3 0 016 0z"
                />
              </svg>
            </div>
          </button>
          <button
            onClick={() => {
              if (trip.members.length === 0) {
                showAlert(
                  "you need to add some friends to the tab first!",
                  "lonely trip? 🧍",
                );
              } else {
                setIsAddingExpense(true);
              }
            }}
            aria-label="add expense"
            className="flex items-center gap-3 pl-6 pr-2 py-2 bg-stone-900 text-white rounded-full shadow-[0_10px_40px_rgba(0,0,0,0.3)] hover:bg-emerald-600 active:scale-95 transition-all duration-300 group"
          >
            <span className="text-xs font-black tracking-widest uppercase">
              manual
            </span>
            <div
              className="w-12 h-12 rounded-full bg-white/20 flex items-center justify-center group-hover:bg-white/30 transition-colors shadow-inner"
              aria-hidden="true"
            >
              <svg
                className="w-6 h-6 group-hover:rotate-90 transition-transform duration-300"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2.5}
                  d="M12 4v16m8-8H4"
                />
              </svg>
            </div>
          </button>
        </div>
      )}

      {/* 🔥 U12: honest stage-based scanning overlay (no Math.random) */}
      <ScanningOverlay stage={scanStage} />

      {/* 🔥 finding #3: payer breakdown sheet */}
      {payerPresence.render && shownPayerExpense && (
        <div
          data-closing={payerPresence.closing || undefined}
          className="fixed inset-0 bg-stone-900/40 backdrop-blur-md z-60 flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-300"
          role="dialog"
          aria-modal="true"
          aria-labelledby="payer-breakdown-title"
          onClick={() => setPayerBreakdownExpense(null)}
        >
          <div
            ref={payerSheetRef}
            className="bg-[#fdfbf7] w-full max-w-md rounded-t-[2.5rem] sm:rounded-[2.5rem] shadow-2xl flex flex-col animate-in slide-in-from-bottom-full sm:zoom-in-95 duration-500 overflow-hidden relative pb-8 sm:pb-6"
            onClick={(e) => e.stopPropagation()}
          >
            <SheetHandle />
            <div className="px-6 py-5 pt-8 sm:pt-6 border-b-2 border-stone-100 flex justify-between items-center bg-white z-10 shadow-sm">
              <h2
                id="payer-breakdown-title"
                className="text-xl font-black text-stone-800 flex items-center gap-2"
              >
                <span aria-hidden="true">👥</span>
                payers
              </h2>
              <button
                onClick={() => setPayerBreakdownExpense(null)}
                aria-label="close"
                className="w-9 h-9 bg-stone-100 rounded-full flex items-center justify-center text-stone-500 hover:bg-stone-200 active:scale-90 transition-all font-bold"
              >
                ×
              </button>
            </div>
            <div className="p-6">
              <p className="text-sm font-bold text-stone-500 mb-4 truncate">
                {shownPayerExpense.title}
              </p>
              <div className="space-y-2">
                {Object.entries(shownPayerExpense.paidBy).map(
                  ([id, amt]) => {
                    const name = getMemberName(id);
                    const pct =
                      shownPayerExpense.totalAmount > 0
                        ? Math.round(
                            (amt / shownPayerExpense.totalAmount) * 100,
                          )
                        : 0;
                    return (
                      <div
                        key={id}
                        className="flex items-center justify-between p-3 bg-white border-2 border-stone-100 rounded-2xl"
                      >
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <div
                            className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 text-xs font-black border ${getAvatarColor(name)}`}
                            aria-hidden="true"
                          >
                            {getInitials(name)}
                          </div>
                          <div className="flex flex-col min-w-0">
                            <span className="font-extrabold text-stone-800 truncate">
                              {name}
                            </span>
                            <span className="text-[10px] font-black text-stone-400 uppercase tracking-widest">
                              {pct}% of total
                            </span>
                          </div>
                        </div>
                        <span className="font-black text-emerald-600 shrink-0">
                          {currencySymbol}
                          {formatMoney(amt, currencyCode)}
                        </span>
                      </div>
                    );
                  },
                )}
              </div>
              <div className="mt-4 pt-4 border-t-2 border-stone-100 flex justify-between items-center">
                <span className="text-xs font-black text-stone-400 uppercase tracking-widest">
                  total
                </span>
                <span className="font-black text-stone-800 text-lg">
                  {currencySymbol}
                  {formatMoney(shownPayerExpense.totalAmount, currencyCode)}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {formPresence.render && (
        <div
          data-closing={formPresence.closing || undefined}
          className="fixed inset-0 bg-stone-900/40 backdrop-blur-md z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-300">
          <div ref={formSheetRef} className="bg-[#fdfbf7] w-full max-w-md lg:max-w-3xl h-[92vh] sm:h-auto sm:max-h-[92vh] rounded-t-[2.5rem] sm:rounded-[2.5rem] shadow-2xl flex flex-col animate-in slide-in-from-bottom-full sm:zoom-in-95 duration-500 overflow-hidden relative">
            <SheetHandle />
            <div data-sheet-grip className="px-6 py-5 pt-8 sm:pt-6 border-b-2 border-stone-100 flex justify-between items-center bg-white z-10 shadow-sm">
              <h2 className="text-2xl font-black text-stone-800">
                {shownEditingExpense ? "edit expense ✏️" : "new expense 💸"}
              </h2>
              <button
                onClick={() => {
                  setIsAddingExpense(false);
                  setEditingExpense(undefined);
                }}
                aria-label="close"
                className="w-10 h-10 bg-stone-100 rounded-full flex items-center justify-center text-stone-500 hover:bg-rose-100 hover:text-rose-500 hover:rotate-90 active:scale-90 transition-all font-bold text-lg"
              >
                ×
              </button>
            </div>
            <div className="flex-1 overflow-y-auto overscroll-contain p-6 pb-12">
              <ExpenseForm
                members={trip.members}
                initialExpense={shownEditingExpense}
                categoryAutoDetected={
                  !!shownEditingExpense && shownEditingExpense.id === autoCategoryId
                }
                onSave={handleSaveExpense}
                onCancel={() => {
                  setIsAddingExpense(false);
                  setEditingExpense(undefined);
                }}
                currencySymbol={currencySymbol}
                currencyCode={currencyCode}
              />
            </div>
          </div>
        </div>
      )}

      <TripSettingsModal
        key={showSettings ? "open" : "closed"}
        isOpen={showSettings}
        onClose={() => setShowSettings(false)}
        trip={trip}
      />
      <MemberModal
        isOpen={isMemberModalOpen}
        onClose={() => setIsMemberModalOpen(false)}
        trip={trip}
      />
      <SettlementModal
        isOpen={showSettlementModal}
        onClose={() => setShowSettlementModal(false)}
        members={trip.members}
        memberDetails={memberDetails}
        settlements={settlements}
        currencySymbol={currencySymbol}
        currencyCode={currencyCode}
      />

      {showScanner && (
        <CameraScanner
          onClose={() => setShowScanner(false)}
          onUploadFallback={() => {
            setShowScanner(false);
            setTimeout(() => {
              fileInputRef.current?.click();
            }, 100);
          }}
          onCapture={(file) => {
            setShowScanner(false);
            processReceiptFile(file);
          }}
        />
      )}

      {/* off-screen trip snapshot for exporting.
          fixed 720x900 (4:5) frame, same as the receipt card — the png is the
          same size for every trip, so it can't be crop-clipped. the card
          floats centred; "the crew" was already capped at 6, and the trip name
          is clamped below, so it can never outgrow the frame. */}
      {trip && (
        <div
          className={
            snapshotPreviewZoom
              ? "fixed inset-0 z-9999 bg-stone-300 flex items-center justify-center"
              : "overflow-hidden absolute -left-2499.75 top-0 pointer-events-none"
          }
        >
          <div
            style={snapshotPreviewZoom ? { zoom: snapshotPreviewZoom } : undefined}
            className={snapshotPreviewZoom ? "shadow-2xl" : undefined}
          >
          <div
            ref={shareCardRef}
            className="w-[720px] h-[900px] bg-emerald-50 flex items-center justify-center relative font-sans overflow-hidden"
          >
            {/* decorative background blobs — on the frame, so they hug the
                image's corners rather than floating mid-canvas. scaled up with
                the frame itself (it's 720 wide now, not 450). */}
            <div className="absolute top-0 right-0 w-56 h-56 bg-emerald-200/40 rounded-bl-full mix-blend-multiply"></div>
            <div className="absolute bottom-0 left-0 w-44 h-44 bg-emerald-200/40 rounded-tr-full mix-blend-multiply"></div>

            {/* 500px, not wider — see the receipt card: the mat is the point,
                and at 620 it collapsed to a rim. */}
            <div className="w-[500px] bg-white border-2 border-emerald-100 rounded-[3rem] p-10 shadow-xl relative z-10 flex flex-col items-center text-center">
              <div className="w-22 h-22 bg-emerald-50 border-2 border-emerald-100 rounded-2xl flex items-center justify-center mb-5 shadow-sm">
                <Emoji char="🎒" className="h-11! w-11!" />
              </div>

              {/* clamped: an unbounded trip name was the last thing that could
                  still change this card's height */}
              <h1 className="text-[2.5rem] font-black text-stone-800 leading-tight mb-3 line-clamp-2">
                {trip.name}
              </h1>

              <span className="font-bold text-stone-400 text-[11px] uppercase tracking-widest mb-8 border-b-2 border-stone-100 pb-2 px-5">
                trip snapshot
              </span>

              {/* hero amount — p-6 and text-6xl are both ceilings, not taste:
                  at 500 wide this block leaves ~372px and "Rp 2,089,505"
                  needs ~324. anything bigger overflows on a fat trip. */}
              <div className="w-full bg-[#fdfbf7] rounded-3xl p-6 mb-8 border-2 border-stone-100 shadow-inner">
                <span className="text-xs font-black text-stone-400 uppercase tracking-widest block mb-2">
                  total group spend
                </span>
                <span className="text-6xl font-black text-emerald-500 flex items-start justify-center">
                  <span className="text-3xl mt-2 mr-1.5">{currencySymbol}</span>
                  {formatMoney(totalTripCost, currencyCode)}
                </span>
              </div>

              <div className="flex flex-col items-center gap-3 mb-8 w-full">
                <span className="text-[10px] font-black text-stone-300 uppercase tracking-widest">
                  the crew
                </span>
                <div className="flex gap-2 flex-wrap justify-center">
                  {trip.members.slice(0, 6).map((m) => (
                    <span
                      key={m.id}
                      className="text-sm font-extrabold bg-stone-100 border border-stone-200/60 text-stone-500 px-3.5 py-2 rounded-xl"
                    >
                      {m.name}
                    </span>
                  ))}
                  {trip.members.length > 6 && (
                    <span className="text-sm font-extrabold bg-stone-100 border border-stone-200/60 text-stone-400 px-3.5 py-2 rounded-xl">
                      +{trip.members.length - 6} more
                    </span>
                  )}
                </div>
              </div>

              <div className="w-full border-t-2 border-dashed border-stone-200 mb-6"></div>

              <span className="text-xs font-black text-emerald-600/40 uppercase tracking-widest">
                powered by nest.
              </span>
            </div>
          </div>
          </div>
        </div>
      )}
    </main>
  );
}
