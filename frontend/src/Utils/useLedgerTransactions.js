import { useCallback, useEffect, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useSearchParams } from "react-router-dom";
import {
  getLedgerTransactionsAsync,
  resetLedger,
} from "../features/LedgerSlice";
import { getPageLimit } from "./Common";

const useLedgerTransactions = (type, id) => {
  const dispatch = useDispatch();
  const [searchParams, setSearchParams] = useSearchParams();
  const { transactions, pagination, totals, loading } = useSelector(
    (state) => state.Ledger,
  );

  const page = Math.max(parseInt(searchParams.get("page"), 10) || 1, 1);
  const limit = getPageLimit(searchParams);
  const dateFrom = searchParams.get("dateFrom") || "";
  const dateTo = searchParams.get("dateTo") || "";

  const [filters, setFilters] = useState({ dateFrom, dateTo });
  const [reloadKey, setReloadKey] = useState(0);

  // Keep the draft in step with the URL (back/forward navigation, reset).
  useEffect(() => {
    setFilters({ dateFrom, dateTo });
  }, [dateFrom, dateTo]);

  useEffect(() => {
    if (!id) return undefined;
    let cancelled = false;

    dispatch(
      getLedgerTransactionsAsync({ type, id, page, limit, dateFrom, dateTo }),
    ).then((action) => {
      if (cancelled || !getLedgerTransactionsAsync.fulfilled.match(action)) {
        return;
      }
      const { transactions: rows = [], totalPages = 1 } = action.payload || {};
      const lastPage = Math.max(Number(totalPages) || 1, 1);
      // Past the end after deletes: step back. Setting page = lastPage makes
      // page > totalPages false on the next fetch, so this cannot loop.
      if (rows.length === 0 && page > lastPage) {
        setSearchParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.set("page", String(lastPage));
            return next;
          },
          { replace: true },
        );
      }
    });

    return () => {
      cancelled = true;
    };
  }, [
    dispatch,
    setSearchParams,
    type,
    id,
    page,
    limit,
    dateFrom,
    dateTo,
    reloadKey,
  ]);

  useEffect(() => () => dispatch(resetLedger()), [dispatch]);

  const applyFilters = useCallback(() => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (filters.dateFrom) next.set("dateFrom", filters.dateFrom);
      else next.delete("dateFrom");
      if (filters.dateTo) next.set("dateTo", filters.dateTo);
      else next.delete("dateTo");
      next.set("page", "1");
      return next;
    });
  }, [filters, setSearchParams]);

  const resetFilters = useCallback(() => {
    setFilters({ dateFrom: "", dateTo: "" });
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete("dateFrom");
      next.delete("dateTo");
      next.set("page", "1");
      return next;
    });
  }, [setSearchParams]);

  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  return {
    transactions,
    totals,
    pagination,
    loading,
    filters,
    setFilters,
    applyFilters,
    resetFilters,
    reload,
    appliedFilters: { dateFrom, dateTo },
    isFilterApplied: Boolean(dateFrom || dateTo),
  };
};

export default useLedgerTransactions;
