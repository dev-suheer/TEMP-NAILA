import express from "express";
import { listEntriesHandler, LedgerType } from "../../services/AccountLedgerService.js";
import { superAdminAndAdminOnly } from "../../middleware/Auth.js";
import {
  applyDiscountOnProcessAccount,
  claimProcessAccount,
  deleteClaimProcessAccount,
  deleteBillAndProcessOrder,
  generateGatePassPdfFunction,
  generateProcessBill,
  getAllProcessBills,
  getLastAdditionalExpenditure,
  getProcessillById,
  markAsPaid,
  temporaryAcoountUpdate,
} from "../../controllers/Process/ProcessBillsController.js";

const processBillRouter = express.Router();

processBillRouter.post(
  "/generateProcessBill",
  superAdminAndAdminOnly,
  generateProcessBill
);
processBillRouter.post(
  "/getProcessillById",
  superAdminAndAdminOnly,
  getProcessillById
);
processBillRouter.post(
  "/getLastAdditionalExpenditure",
  superAdminAndAdminOnly,
  getLastAdditionalExpenditure
);
processBillRouter.post(
    "/getAllProcessBills",
    superAdminAndAdminOnly,
    getAllProcessBills
  );
processBillRouter.post(
    "/generateGatePassPdfFunction",
    superAdminAndAdminOnly,
    generateGatePassPdfFunction
  );
  processBillRouter.post(
    "/deleteBillAndProcessOrder",
    superAdminAndAdminOnly,
    deleteBillAndProcessOrder
  );
  processBillRouter.post(
    "/markAsPaid",
    superAdminAndAdminOnly,
    markAsPaid
  );
  processBillRouter.post(
    "/applyDiscountOnProcessAccount",
    superAdminAndAdminOnly,
    applyDiscountOnProcessAccount
  );
  processBillRouter.post(
    "/claimProcessAccount",
    superAdminAndAdminOnly,
    claimProcessAccount
  );
  processBillRouter.post(
    "/deleteClaimProcessAccount",
    superAdminAndAdminOnly,
    deleteClaimProcessAccount
  );
    processBillRouter.put(
    "/temporaryAcoountUpdate",
    superAdminAndAdminOnly,
    temporaryAcoountUpdate
  );

processBillRouter.get(
  "/getProcessAccountTransactions/:id",
  superAdminAndAdminOnly,
  listEntriesHandler(LedgerType.PROCESS)
);

export default processBillRouter;
