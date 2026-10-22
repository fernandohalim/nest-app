import { create } from "zustand";
import { supabase } from "@/lib/supabase";
import { Trip, Expense, Member, ExpenseItem, Profile, Payment } from "@/lib/types";
import { MergeExpensePayload } from "@/lib/merge";
import { sanitizeNickname } from "@/lib/nickname";
import { User } from "@supabase/supabase-js";
import { v4 as uuidv4 } from "uuid";

interface SupabaseExpenseRow {
  id: string;
  title: string;
  total_amount: number;
  paid_by: Record<string, number>;
  owed_by: Record<string, number>;
  split_type: "equal" | "exact" | "adjustment";
  items?: ExpenseItem[];
  adjustments?: Record<string, number>;
  settled_shares?: Record<string, boolean>;
  expense_date: string;
  created_at: string;
  category: string;
  is_kept?: boolean;
  retention_from?: string;
}

interface SupabaseTripRow {
  id: string;
  name: string;
  date: string;
  currency: string;
  created_at: string;
  updated_at: string;
  owner_id: string;
  owner_name: string;
  is_kept: boolean;
  is_collaborative: boolean;
  // only present on the home list fetch (embedded for the member count)
  members?: { id: string; name: string }[];
  // home list only: just the bill amounts, summed into the row total
  expenses?: { total_amount: number }[];
}

interface SupabasePaymentRow {
  id: string;
  from_member: string;
  to_member: string;
  amount: number | string;
  expense_id: string | null;
  paid_at: string;
}

const mapPayment = (p: SupabasePaymentRow): Payment => ({
  id: p.id,
  from: p.from_member,
  to: p.to_member,
  amount: Number(p.amount),
  expenseId: p.expense_id,
  paidAt: p.paid_at,
});

const mapExpense = (exp: SupabaseExpenseRow): Expense => ({
  id: exp.id,
  title: exp.title,
  totalAmount: exp.total_amount,
  paidBy: exp.paid_by,
  owedBy: exp.owed_by,
  splitType: exp.split_type,
  items: exp.items,
  adjustments: exp.adjustments,
  settledShares: exp.settled_shares,
  expenseDate: exp.expense_date,
  createdAt: exp.created_at,
  category: exp.category || "other",
  isKept: exp.is_kept ?? false,
  retentionFrom: exp.retention_from || exp.created_at,
});

interface TripStore {
  user: User | null;
  setUser: (user: User | null) => void;

  profile: Profile | null;
  fetchOrCreateProfile: (user: User) => Promise<void>;
  updateNickname: (newNickname: string) => Promise<void>;

  trips: Trip[];
  isLoading: boolean;
  isSyncing: boolean;
  notFoundTripIds: Set<string>;

  fetchTrips: () => Promise<void>;
  fetchTrip: (tripId: string) => Promise<void>;
  addTrip: (trip: Trip) => Promise<void>;
  updateTripDetails: (
    tripId: string,
    newName: string,
    newCurrency: string,
  ) => Promise<void>;
  setTripKept: (tripId: string, isKept: boolean) => Promise<void>;
  deleteTrip: (tripId: string) => Promise<void>;

  addMember: (tripId: string, member: Member) => Promise<void>;
  updateMember: (
    tripId: string,
    memberId: string,
    newName: string,
  ) => Promise<void>;
  deleteMember: (tripId: string, memberId: string) => Promise<void>;

  addExpense: (tripId: string, expense: Expense) => Promise<void>;
  updateExpense: (
    tripId: string,
    expenseId: string,
    expense: Expense,
  ) => Promise<void>;
  deleteExpense: (tripId: string, expenseId: string) => Promise<void>;
  // 3.5 payments. marking a bill share records a payment tagged with that
  // bill for whatever is still unpaid; unmarking removes its payments.
  markSharePaid: (
    tripId: string,
    expenseId: string,
    memberId: string,
  ) => Promise<void>;
  unmarkSharePaid: (
    tripId: string,
    expenseId: string,
    memberId: string,
  ) => Promise<void>;
  recordPayment: (
    tripId: string,
    payment: { from: string; to: string; amount: number },
  ) => Promise<void>;
  deletePayment: (tripId: string, paymentId: string) => Promise<void>;

  subscribeToTrip: (tripId: string) => () => void;
  toggleCollaborative: (
    tripId: string,
    isCollaborative: boolean,
  ) => Promise<void>;

  mergeQuickSplits: (args: {
    targetTripId: string | null;
    newTrip?: { name: string; currency: string };
    newMembers: { id: string; name: string }[];
    expenses: MergeExpensePayload[];
  }) => Promise<string>;
}

export const useTripStore = create<TripStore>((set, get) => ({
  user: null,
  setUser: (user) => {
    set({ user });
    if (!user) set({ profile: null });
  },

  profile: null,

  fetchOrCreateProfile: async (user: User) => {
    const { data: existing } = await supabase
      .from("profiles")
      .select("user_id, nickname")
      .eq("user_id", user.id)
      .maybeSingle();

    if (existing) {
      set({ profile: existing as Profile });
      return;
    }

    const seed = sanitizeNickname(
      user.user_metadata?.full_name || user.email?.split("@")[0],
    );

    const { data: created, error } = await supabase
      .from("profiles")
      .insert({ user_id: user.id, nickname: seed })
      .select("user_id, nickname")
      .single();

    if (created && !error) {
      set({ profile: created as Profile });
    } else {
      const { data: refetched } = await supabase
        .from("profiles")
        .select("user_id, nickname")
        .eq("user_id", user.id)
        .maybeSingle();
      if (refetched) set({ profile: refetched as Profile });
    }
  },

  updateNickname: async (newNickname: string) => {
    const user = get().user;
    if (!user) return;

    set({ isSyncing: true });

    try {
      const { data, error: profErr } = await supabase
        .from("profiles")
        .update({ nickname: newNickname })
        .eq("user_id", user.id)
        .select("user_id, nickname")
        .single();

      if (profErr || !data) {
        throw profErr || new Error("profile update returned nothing");
      }

      // optimistic local update
      set({ profile: data as Profile });

      const { error: tripsErr } = await supabase
        .from("trips")
        .update({ owner_name: newNickname })
        .eq("owner_id", user.id);

      if (tripsErr) {
        console.warn(
          "nickname updated on profile but trip propagation failed:",
          tripsErr,
        );
        // don't throw — profile is the source of truth, trips will reconcile
        // on next fetch. user-visible state on this client is already correct
        // via the local update below.
      }

      set((state) => ({
        trips: state.trips.map((t) =>
          t.owner_id === user.id ? { ...t, owner_name: newNickname } : t,
        ),
      }));
    } finally {
      set({ isSyncing: false });
    }
  },

  trips: [],
  isLoading: false,
  isSyncing: false,
  notFoundTripIds: new Set<string>(),

  fetchTrips: async () => {
    const currentUser = get().user;
    if (!currentUser) return;

    set({ isLoading: true });

    const { data: ownedTrips } = await supabase
      .from("trips")
      .select("*, members(id, name), expenses(total_amount)")
      .eq("owner_id", currentUser.id);
    const { data: linkedData } = await supabase
      .from("user_trips")
      .select("trips(*, members(id, name), expenses(total_amount))")
      .eq("user_id", currentUser.id);

    const allTripsMap = new Map<string, SupabaseTripRow>();

    if (ownedTrips) {
      ownedTrips.forEach((t) => allTripsMap.set(t.id, t));
    }

    if (linkedData) {
      const safeLinkedData = linkedData as unknown as {
        trips: SupabaseTripRow | SupabaseTripRow[] | null;
      }[];
      safeLinkedData.forEach((link) => {
        if (!link.trips) return;
        if (Array.isArray(link.trips)) {
          link.trips.forEach((t) => allTripsMap.set(t.id, t));
        } else {
          allTripsMap.set(link.trips.id, link.trips);
        }
      });
    }

    const combinedTrips = Array.from(allTripsMap.values()).sort(
      (a, b) =>
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
    );

    const mappedTrips = combinedTrips.map((t) => ({
      id: t.id,
      name: t.name,
      date: t.date || "",
      currency: t.currency || "IDR",
      createdAt: t.created_at,
      updatedAt: t.updated_at || t.created_at,
      owner_id: t.owner_id,
      owner_name: t.owner_name,
      is_kept: t.is_kept ?? false,
      members: t.members ?? [],
      expenses: [],
      totalSpent: (t.expenses ?? []).reduce(
        (sum, e) => sum + Number(e.total_amount || 0),
        0,
      ),
      is_collaborative: t.is_collaborative || false,
    }));

    set({ trips: mappedTrips, isLoading: false });
  },

  fetchTrip: async (tripId: string) => {
    set({ isLoading: true });

    const [tripRes, membersRes, expensesRes, paymentsRes] = await Promise.all([
      supabase.from("trips").select("*").eq("id", tripId).single(),
      supabase.from("members").select("*").eq("trip_id", tripId),
      supabase
        .from("expenses")
        .select("*")
        .eq("trip_id", tripId)
        .order("expense_date", { ascending: false }),
      supabase
        .from("trip_payments")
        .select("id, from_member, to_member, amount, expense_id, paid_at")
        .eq("trip_id", tripId)
        .order("paid_at", { ascending: false }),
    ]);

    if (tripRes.error || !tripRes.data) {
      set((state) => {
        const nextNotFound = new Set(state.notFoundTripIds);
        nextNotFound.add(tripId);
        return {
          trips: state.trips.filter((t) => t.id !== tripId),
          notFoundTripIds: nextNotFound,
          isLoading: false,
        };
      });
      return;
    }

    const fullTrip: Trip = {
      id: tripRes.data.id,
      name: tripRes.data.name,
      date: tripRes.data.date || "",
      currency: tripRes.data.currency || "IDR",
      createdAt: tripRes.data.created_at,
      updatedAt: tripRes.data.updated_at || tripRes.data.created_at,
      owner_id: tripRes.data.owner_id,
      owner_name: tripRes.data.owner_name,
      is_kept: tripRes.data.is_kept ?? false,
      members: membersRes.data || [],
      expenses: (expensesRes.data || []).map(mapExpense),
      payments: (paymentsRes.data || []).map(mapPayment),
      is_collaborative: tripRes.data.is_collaborative || false,
    };

    set((state) => {
      // clear from notFound set if it's there (e.g. trip was recreated)
      const nextNotFound = new Set(state.notFoundTripIds);
      nextNotFound.delete(tripId);

      const exists = state.trips.find((t) => t.id === tripId);
      if (exists) {
        return {
          trips: state.trips.map((t) => (t.id === tripId ? fullTrip : t)),
          notFoundTripIds: nextNotFound,
          isLoading: false,
        };
      }
      return {
        trips: [...state.trips, fullTrip],
        notFoundTripIds: nextNotFound,
        isLoading: false,
      };
    });
  },

  addTrip: async (trip) => {
    set({ isSyncing: true });
    const currentUser = get().user;
    if (!currentUser) {
      set({ isSyncing: false });
      return;
    }

    set((state) => ({ trips: [trip, ...state.trips] }));

    const profile = get().profile;
    const displayName =
      profile?.nickname ||
      currentUser.user_metadata?.full_name ||
      currentUser.email?.split("@")[0] ||
      "someone";

    await supabase.from("trips").insert({
      id: trip.id,
      name: trip.name,
      date: trip.date,
      currency: trip.currency,
      created_at: trip.createdAt,
      owner_id: currentUser.id,
      owner_name: displayName,
    });
    set({ isSyncing: false });
  },

  updateTripDetails: async (tripId, newName, newCurrency) => {
    set({ isSyncing: true });
    set((state) => ({
      trips: state.trips.map((t) =>
        t.id === tripId
          ? {
              ...t,
              name: newName,
              currency: newCurrency,
              updatedAt: new Date().toISOString(),
            }
          : t,
      ),
    }));
    await supabase
      .from("trips")
      .update({ name: newName, currency: newCurrency })
      .eq("id", tripId);
    set({ isSyncing: false });
  },

  // the trips_touch_updated_at trigger bumps updated_at on this write, so
  // "stop keeping" restarts a fresh 7-day countdown — mirror that locally.
  setTripKept: async (tripId, isKept) => {
    set({ isSyncing: true });
    set((state) => ({
      trips: state.trips.map((t) =>
        t.id === tripId
          ? { ...t, is_kept: isKept, updatedAt: new Date().toISOString() }
          : t,
      ),
    }));
    await supabase.from("trips").update({ is_kept: isKept }).eq("id", tripId);
    set({ isSyncing: false });
  },

  toggleCollaborative: async (tripId, isCollaborative) => {
    set({ isSyncing: true });
    set((state) => ({
      trips: state.trips.map((t) =>
        t.id === tripId
          ? {
              ...t,
              is_collaborative: isCollaborative,
              updatedAt: new Date().toISOString(),
            }
          : t,
      ),
    }));
    await supabase
      .from("trips")
      .update({ is_collaborative: isCollaborative })
      .eq("id", tripId);
    set({ isSyncing: false });
  },

  deleteTrip: async (tripId) => {
    set({ isSyncing: true });
    set((state) => ({
      trips: state.trips.filter((t) => t.id !== tripId),
    }));
    await supabase.from("trips").delete().eq("id", tripId);
    set({ isSyncing: false });
  },

  addMember: async (tripId, member) => {
    set({ isSyncing: true });
    set((state) => ({
      trips: state.trips.map((t) =>
        t.id === tripId ? { ...t, members: [...t.members, member] } : t,
      ),
    }));
    await supabase
      .from("members")
      .insert({ id: member.id, trip_id: tripId, name: member.name });
    set({ isSyncing: false });
  },

  updateMember: async (tripId, memberId, newName) => {
    set({ isSyncing: true });
    set((state) => ({
      trips: state.trips.map((t) =>
        t.id === tripId
          ? {
              ...t,
              members: t.members.map((m) =>
                m.id === memberId ? { ...m, name: newName } : m,
              ),
            }
          : t,
      ),
    }));
    await supabase.from("members").update({ name: newName }).eq("id", memberId);
    set({ isSyncing: false });
  },

  deleteMember: async (tripId, memberId) => {
    set({ isSyncing: true });
    set((state) => ({
      trips: state.trips.map((t) =>
        t.id === tripId
          ? { ...t, members: t.members.filter((m) => m.id !== memberId) }
          : t,
      ),
    }));
    await supabase.from("members").delete().eq("id", memberId);
    set({ isSyncing: false });
  },

  addExpense: async (tripId, expense) => {
    set({ isSyncing: true });
    set((state) => ({
      trips: state.trips.map((t) => {
        if (t.id === tripId) {
          const newExpenses = [expense, ...t.expenses].sort(
            (a, b) =>
              new Date(b.expenseDate).getTime() -
              new Date(a.expenseDate).getTime(),
          );
          return { ...t, expenses: newExpenses };
        }
        return t;
      }),
    }));
    const { user } = get();
    await supabase.from("expenses").insert({
      id: expense.id,
      trip_id: tripId,
      title: expense.title,
      total_amount: expense.totalAmount,
      paid_by: expense.paidBy,
      owed_by: expense.owedBy,
      split_type: expense.splitType,
      items: expense.items || null,
      adjustments: expense.adjustments || null,
      settled_shares: expense.settledShares || null,
      expense_date: expense.expenseDate,
      created_at: expense.createdAt,
      category: expense.category || "other",
      created_by: user?.id ?? null,
    });
    set({ isSyncing: false });
  },

  updateExpense: async (tripId, expenseId, expense) => {
    set({ isSyncing: true });
    set((state) => ({
      trips: state.trips.map((t) => {
        if (t.id === tripId) {
          const newExpenses = t.expenses
            .map((e) => (e.id === expenseId ? expense : e))
            .sort(
              (a, b) =>
                new Date(b.expenseDate).getTime() -
                new Date(a.expenseDate).getTime(),
            );
          return { ...t, expenses: newExpenses };
        }
        return t;
      }),
    }));
    await supabase
      .from("expenses")
      .update({
        title: expense.title,
        total_amount: expense.totalAmount,
        paid_by: expense.paidBy,
        owed_by: expense.owedBy,
        split_type: expense.splitType,
        items: expense.items || null,
        adjustments: expense.adjustments || null,
        settled_shares: expense.settledShares || null,
        expense_date: expense.expenseDate,
        category: expense.category || "other",
      })
      .eq("id", expenseId);
    set({ isSyncing: false });
  },

  deleteExpense: async (tripId, expenseId) => {
    set({ isSyncing: true });
    set((state) => ({
      trips: state.trips.map((t) =>
        t.id === tripId
          ? { ...t, expenses: t.expenses.filter((e) => e.id !== expenseId) }
          : t,
      ),
    }));
    await supabase.from("expenses").delete().eq("id", expenseId);
    set({ isSyncing: false });
  },

  markSharePaid: async (tripId, expenseId, memberId) => {
    const trip = get().trips.find((t) => t.id === tripId);
    const expense = trip?.expenses.find((e) => e.id === expenseId);
    if (!trip || !expense) return;

    const payerIds = Object.keys(expense.paidBy);
    if (payerIds.length !== 1 || payerIds[0] === memberId) {
      console.warn("markSharePaid: needs a single payer other than the member", {
        expenseId,
      });
      return;
    }

    const owed = expense.owedBy[memberId] || 0;
    const alreadyPaid = (trip.payments || [])
      .filter((p) => p.expenseId === expenseId && p.from === memberId)
      .reduce((sum, p) => sum + p.amount, 0);
    const amount = Math.round((owed - alreadyPaid) * 100) / 100;
    if (amount <= 0) return;

    set({ isSyncing: true });
    const payment: Payment = {
      id: uuidv4(),
      from: memberId,
      to: payerIds[0],
      amount,
      expenseId,
      paidAt: new Date().toISOString(),
    };
    // the legacy flag is kept in step so builds before 3.5 still agree
    const updatedShares = { ...expense.settledShares, [memberId]: true };
    set((state) => ({
      trips: state.trips.map((t) =>
        t.id === tripId
          ? {
              ...t,
              payments: [payment, ...(t.payments || [])],
              expenses: t.expenses.map((e) =>
                e.id === expenseId ? { ...e, settledShares: updatedShares } : e,
              ),
            }
          : t,
      ),
    }));

    const { user } = get();
    await supabase.from("trip_payments").insert({
      id: payment.id,
      trip_id: tripId,
      from_member: payment.from,
      to_member: payment.to,
      amount: payment.amount,
      expense_id: expenseId,
      paid_at: payment.paidAt,
      created_by: user?.id ?? null,
    });
    await supabase
      .from("expenses")
      .update({ settled_shares: updatedShares })
      .eq("id", expenseId);
    set({ isSyncing: false });
  },

  unmarkSharePaid: async (tripId, expenseId, memberId) => {
    const trip = get().trips.find((t) => t.id === tripId);
    const expense = trip?.expenses.find((e) => e.id === expenseId);
    if (!trip || !expense) return;

    set({ isSyncing: true });
    const updatedShares = { ...expense.settledShares, [memberId]: false };
    set((state) => ({
      trips: state.trips.map((t) =>
        t.id === tripId
          ? {
              ...t,
              payments: (t.payments || []).filter(
                (p) => !(p.expenseId === expenseId && p.from === memberId),
              ),
              expenses: t.expenses.map((e) =>
                e.id === expenseId ? { ...e, settledShares: updatedShares } : e,
              ),
            }
          : t,
      ),
    }));

    await supabase
      .from("trip_payments")
      .delete()
      .eq("expense_id", expenseId)
      .eq("from_member", memberId);
    await supabase
      .from("expenses")
      .update({ settled_shares: updatedShares })
      .eq("id", expenseId);
    set({ isSyncing: false });
  },

  recordPayment: async (tripId, { from, to, amount }) => {
    const rounded = Math.round(amount * 100) / 100;
    if (rounded <= 0 || from === to) return;

    set({ isSyncing: true });
    const payment: Payment = {
      id: uuidv4(),
      from,
      to,
      amount: rounded,
      expenseId: null,
      paidAt: new Date().toISOString(),
    };
    set((state) => ({
      trips: state.trips.map((t) =>
        t.id === tripId
          ? { ...t, payments: [payment, ...(t.payments || [])] }
          : t,
      ),
    }));

    const { user } = get();
    await supabase.from("trip_payments").insert({
      id: payment.id,
      trip_id: tripId,
      from_member: from,
      to_member: to,
      amount: payment.amount,
      paid_at: payment.paidAt,
      created_by: user?.id ?? null,
    });
    set({ isSyncing: false });
  },

  deletePayment: async (tripId, paymentId) => {
    const trip = get().trips.find((t) => t.id === tripId);
    const payment = trip?.payments?.find((p) => p.id === paymentId);

    // undoing a bill's last payment for that member clears its legacy flag
    // too, or pre-3.5 builds (and a backfill re-run) would still call it paid
    const expense = payment?.expenseId
      ? trip?.expenses.find((e) => e.id === payment.expenseId)
      : undefined;
    const clearsFlag =
      !!expense &&
      !trip?.payments?.some(
        (p) =>
          p.id !== paymentId &&
          p.expenseId === expense.id &&
          p.from === payment!.from,
      );
    const updatedShares = clearsFlag
      ? { ...expense!.settledShares, [payment!.from]: false }
      : undefined;

    set({ isSyncing: true });
    set((state) => ({
      trips: state.trips.map((t) =>
        t.id === tripId
          ? {
              ...t,
              payments: (t.payments || []).filter((p) => p.id !== paymentId),
              expenses: updatedShares
                ? t.expenses.map((e) =>
                    e.id === expense!.id
                      ? { ...e, settledShares: updatedShares }
                      : e,
                  )
                : t.expenses,
            }
          : t,
      ),
    }));
    await supabase.from("trip_payments").delete().eq("id", paymentId);
    if (updatedShares) {
      await supabase
        .from("expenses")
        .update({ settled_shares: updatedShares })
        .eq("id", expense!.id);
    }
    set({ isSyncing: false });
  },

  subscribeToTrip: (tripId: string) => {
    const channel = supabase
      .channel(`trip-${tripId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "expenses",
          filter: `trip_id=eq.${tripId}`,
        },
        () => {
          get().fetchTrip(tripId);
        },
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "members",
          filter: `trip_id=eq.${tripId}`,
        },
        () => {
          get().fetchTrip(tripId);
        },
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "trip_payments",
          filter: `trip_id=eq.${tripId}`,
        },
        () => {
          get().fetchTrip(tripId);
        },
      )
      .on(
        "postgres_changes",
        {
          event: "DELETE",
          schema: "public",
          table: "trips",
          filter: `id=eq.${tripId}`,
        },
        () => {
          set((state) => {
            const nextNotFound = new Set(state.notFoundTripIds);
            nextNotFound.add(tripId);
            return {
              trips: state.trips.filter((t) => t.id !== tripId),
              notFoundTripIds: nextNotFound,
            };
          });
        },
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  },

  mergeQuickSplits: async ({ targetTripId, newTrip, newMembers, expenses }) => {
    const currentUser = get().user;
    if (!currentUser) throw new Error("not signed in");

    set({ isSyncing: true });
    try {
      const profile = get().profile;
      const ownerName =
        profile?.nickname ||
        currentUser.user_metadata?.full_name ||
        currentUser.email?.split("@")[0] ||
        "me";

      const { data, error } = await supabase.rpc("merge_quick_splits", {
        p_target_trip_id: targetTripId,
        p_new_trip: newTrip ? { ...newTrip, owner_name: ownerName } : null,
        p_new_members: newMembers,
        p_expenses: expenses,
      });

      if (error) throw error;

      // refetch so the new/updated trip shows up and the merged expenses drop
      // out of the receipts list (they now have a trip_id)
      await get().fetchTrips();

      return data as string;
    } finally {
      set({ isSyncing: false });
    }
  },
}));