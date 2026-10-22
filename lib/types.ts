export interface Member {
  id: string;
  name: string;
}

export interface ExpenseItem {
  id: string;
  name: string;
  price: number;
  assignedTo: string[];
}

export interface Expense {
  id: string;
  title: string;
  totalAmount: number;
  paidBy: Record<string, number>;
  owedBy: Record<string, number>;
  splitType: "equal" | "exact" | "adjustment";

  items?: ExpenseItem[];
  adjustments?: Record<string, number>;
  settledShares?: Record<string, boolean>;

  expenseDate: string;
  createdAt: string;
  category?: string;

  // retention (3.1) — only meaningful for quick splits (no trip). a merged
  // receipt follows its trip's rule, so these are reset on merge.
  isKept?: boolean;
  retentionFrom?: string;
}

export interface Trip {
  id: string;
  name: string;
  date: string;
  currency: string;
  members: Member[];
  expenses: Expense[];
  createdAt: string;
  updatedAt?: string;
  owner_id?: string;
  owner_name?: string;
  // kept trips are never auto-deleted; everything else is reaped after 7 days
  // without activity (updatedAt). owner-only toggle.
  is_kept?: boolean;
  is_collaborative?: boolean;
  // home list only: sum of the trip's bills, fetched without the full
  // expenses (which stay [] there). trip pages sum `expenses` instead.
  totalSpent?: number;
  // 3.5: money that already moved between members. trip pages only (the
  // home list leaves it undefined).
  payments?: Payment[];
}

// 3.5: a recorded transfer. shifts balances like a tiny bill: `from` gets
// credit, `to` gets debit. expenseId is set when it came from marking one
// bill's share paid (that bill then shows paid vs its current share).
export interface Payment {
  id: string;
  from: string;
  to: string;
  amount: number;
  expenseId?: string | null;
  paidAt: string;
}

export interface Release {
  version: string;
  date: string;
  title: string;
  badge: string;
  badgeColor: string;
  features: string[];
}

export interface Transaction {
  from: Member;
  to: Member;
  amount: number;
}

export interface AboutModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export interface CameraScannerProps {
  onCapture: (file: File) => void;
  onClose: () => void;
  onUploadFallback: () => void;
}

export interface CreateTripModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export interface CustomDatePickerProps {
  value: string;
  onChange: (value: string) => void;
  className?: string;
}

export interface Option {
  value: string;
  label: string;
}

export interface CustomSelectProps {
  value: string;
  onChange: (value: string) => void;
  options: Option[];
  className?: string;
}

export interface ExpenseFormProps {
  members: Member[];
  initialExpense?: Expense;
  onSave: (expense: Expense) => void;
  onCancel: () => void;
  currencySymbol?: string;
}

export interface Profile {
  user_id: string;
  nickname: string;
}