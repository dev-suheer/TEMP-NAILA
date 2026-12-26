import axios from "axios";
import { createAsyncThunk, createSlice } from "@reduxjs/toolkit";
import toast from "react-hot-toast";

const LEDGER_URLS = {
  buyers: "/api/buyers/getBuyerTransactions",
  sellers: "/api/sellerRouter/getSellerTransactions",
  process: "/api/processBillRouter/getProcessAccountTransactions",
  pictures: "/api/process/pictures/getPictureAccountTransactions",
  employees: "/api/employ/getEmployeeTransactions",
};

export const LEDGER_PDF_URLS = {
  buyers: "/api/buyers/getBuyerStatementPdf",
  sellers: "/api/sellerRouter/getSellerStatementPdf",
  process: "/api/processBillRouter/getProcessStatementPdf",
  pictures: "/api/process/pictures/getPictureStatementPdf",
};

export const getLedgerTransactionsAsync = createAsyncThunk(
  "get/ledgerTransactions",
  async ({ type, id, page, limit, dateFrom, dateTo }, { rejectWithValue }) => {
    try {
      const url = LEDGER_URLS[type];
      const params = { page, limit };
      if (dateFrom) params.dateFrom = dateFrom;
      if (dateTo) params.dateTo = dateTo;
      const response = await axios.get(`${url}/${id}`, { params });
      return response.data;
    } catch (error) {
      return rejectWithValue(error.response?.data?.error || error.message);
    }
  },
);

const initialState = {
  transactions: [],
  pagination: { page: 1, limit: 30, totalRecords: 0, totalPages: 1 },
  totals: { debit: 0, credit: 0, count: 0 },
  loading: false,
  currentRequestId: null,
};

const LedgerSlice = createSlice({
  name: "Ledger",
  initialState,
  reducers: {
    resetLedger: () => initialState,
  },
  extraReducers: (builder) => {
    builder
      .addCase(getLedgerTransactionsAsync.pending, (state, action) => {
        state.loading = true;
        state.currentRequestId = action.meta.requestId;
      })
      .addCase(getLedgerTransactionsAsync.fulfilled, (state, action) => {
        // Only the latest request may write; stale or post-reset responses are dropped.
        if (action.meta.requestId !== state.currentRequestId) return;
        const data = action.payload || {};
        state.loading = false;
        state.currentRequestId = null;
        state.transactions = data.transactions || [];
        state.pagination = {
          page: data.page ?? 1,
          limit: data.limit ?? 30,
          totalRecords: data.totalRecords ?? 0,
          totalPages: data.totalPages ?? 1,
        };
        state.totals = data.totals || initialState.totals;
      })
      .addCase(getLedgerTransactionsAsync.rejected, (state, action) => {
        if (action.meta.requestId !== state.currentRequestId) return;
        state.loading = false;
        // Drop the previous result: its rows and totals would read as the
        // result of the request that just failed.
        state.transactions = [];
        state.totals = initialState.totals;
        toast.error(action.payload);
      });
  },
});

export const { resetLedger } = LedgerSlice.actions;
export default LedgerSlice.reducer;
