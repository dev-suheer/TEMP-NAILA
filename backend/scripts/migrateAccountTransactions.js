//ONE-TIME: MOVES THE EMBEDDED ACCOUNT LEDGERS INTO ONE TRANSACTION COLLECTION PER ACCOUNT TYPE
//  - BUYERS, SELLERS, PROCESS BILLS, PICTURES ACCOUNTS: credit_debit_history -> BuyerTransactions, SellerTransactions,
//    ProcessAccountTransactions, PictureAccountTransactions. EMPLOYEES: financeData -> EmployeeTransactions
//  - EVERY ENTRY IS COPIED VERBATIM (SAME _id, SAME FIELDS AND VALUES) PLUS accountId, seq, day, createdAt, updatedAt
//  - ONE DB TRANSACTION PER ACCOUNT: COPY, READ BACK AND COMPARE FIELD BY FIELD, CHECK THE DISPLAY ORDER (AND THE CURRENT
//    BALANCE OF AN EMPLOYEE), THEN REMOVE THE LEGACY ARRAY. ANY MISMATCH ROLLS THAT ACCOUNT BACK AND STOPS THE RUN:
//    EARLIER ACCOUNTS STAY FULLY MIGRATED, LATER ONES UNTOUCHED
//  - SAFE TO RUN AGAIN: AN ACCOUNT WITHOUT ITS LEGACY ARRAY IS SKIPPED, SO A SECOND --apply DOES NOTHING
//  - WORKS ON THE STORED DOCUMENTS (DRIVER) SO NO VALUE IS CONVERTED AND THE ACCOUNTS KEEP THEIR updatedAt
//THE BACKEND REFUSES TO START WHILE ANY ACCOUNT STILL HAS ITS LEGACY ARRAY. RUN WITH THE BACKEND STOPPED
//
//TARGET: THE DATABASE COMES ONLY FROM AN EXPLICIT MONGODB_URI ON THE COMMAND LINE, NEVER FROM --env-file .env. EVERY RUN
//PRINTS "Target: <host>/<db>" RIGHT AFTER CONNECTING. CONFIRM THE PRINTED Target IS THE INTENDED DATABASE BEFORE
//APPROVING --apply. --apply ALSO NEEDS --db <name> AND EXITS WITH 1, WRITING NOTHING, UNLESS <name> EQUALS THAT <db>
//TIMEZONE: EVERY RUN SETS TZ=Asia/Karachi AT STARTUP AND PRINTS "TZ: Asia/Karachi". A STORED DATE TEXT THAT IS NOT
//YYYY-MM-DD (E.G. "2026-03-05 23:30") IS READ AS LOCAL TIME, SO IT GETS THE SAME day AS IN A BROWSER IN PAKISTAN,
//WHATEVER TIMEZONE THE MACHINE OR CONTAINER RUNS IN
//MANIFEST: ALWAYS WRITE IT TO A PERSISTENT PATH WITH --manifest <path> AND KEEP IT WITH THE BACKUP, ESPECIALLY WHEN THE
//SCRIPT RUNS IN A CONTAINER (ITS scripts/output IS LOST WITH THE CONTAINER): VERIFYING A RESUMED RUN NEEDS THE FIRST
//RUN'S MANIFEST. A MANIFEST IS NEVER OVERWRITTEN, SO EVERY RUN NEEDS A NEW PATH
//
//REPORT: MONGODB_URI="<uri>" node scripts/migrateAccountTransactions.js --manifest <path>
//        WRITES NOTHING TO THE DATABASE. SAVES THE MANIFEST (PER ACCOUNT: COUNT, DEBIT/CREDIT TOTALS, ID HASH, EMPLOYEE
//        CURRENT BALANCE) TO --manifest <path> (WITHOUT IT: scripts/output/account-ledger-manifest-<YYYYMMDD-HHmmss>.json)
//APPLY:  MONGODB_URI="<uri>" node scripts/migrateAccountTransactions.js --apply --db <name> --manifest <path>
//        REPORT (STOPS ON ANY PROBLEM), SAVES THE MANIFEST, MIGRATES, THEN VERIFIES AGAINST THAT MANIFEST
//VERIFY: MONGODB_URI="<uri>" node scripts/migrateAccountTransactions.js --verify --manifest <path>
//EXITS WITH 1 ON PROBLEMS, ON ANY ERROR WHILE APPLYING, WHEN VERIFY FAILS AND WHEN --db IS MISSING OR WRONG
//
//REVIEW GATE (REHEARSAL AND PRODUCTION): RUN THE REPORT FIRST. ITS OUTPUT AND MANIFEST GO TO THE OWNER, AND --apply RUNS
//ONLY AFTER THE OWNER HAS REVIEWED AND APPROVED IT. PROBLEMS ARE NEVER FIXED SILENTLY: THE OWNER DECIDES EACH FIX
//
//REHEARSAL ON THE DEV STACK (BEFORE THE REAL NIGHT):
//  1. mongodump PRODUCTION -> mongorestore --drop INTO THE DEV DB
//  2. MERGE INTO develop AND LET JENKINS DEPLOY IT. UNTIL THE DEV DB IS MIGRATED, THE NEW BACKEND SHOWS EMPTY HISTORIES
//  3. REPORT, REVIEW, --apply AND VERIFY. RE-RUN --apply (IT MUST FIND NOTHING TO DO). SEPARATELY, RESTORE AGAIN,
//     KILL A RUN MIDWAY AND RESUME IT (VERIFY MUST PASS)
//     EVERY RESTORE INTO THE DEV DB (STEP 1 AND THE RESTORE AGAIN IN STEP 3) MUST ALSO DROP THE FIVE TRANSACTION
//     COLLECTIONS: mongorestore --drop ONLY REPLACES THE COLLECTIONS IN THE ARCHIVE, SO THE ROWS OF AN EARLIER RUN WOULD
//     STAY. MODELS BuyerTransactions, SellerTransactions, ProcessAccountTransactions, PictureAccountTransactions AND
//     EmployeeTransactions, STORED AS THE COLLECTIONS buyertransactions, sellertransactions, processaccounttransactions,
//     pictureaccounttransactions AND employeetransactions
//  4. RESTART THE DEV BACKEND, WALK THE WRITE-FLOW CHECKLIST AND THE BEFORE/AFTER SCREEN CHECK
//  5. NOTE HOW LONG THE RUN TOOK, TO SIZE THE PRODUCTION WINDOW
//
//PRODUCTION CUTOVER (USERS OFFLINE THROUGHOUT):
//  1. STOP THE PRODUCTION BACKEND CONTAINER
//  2. mongodump --uri "$MONGODB_URI" --gzip --archive=pre-ledger-migration-<date>.gz, THEN TEST-RESTORE IT INTO A SCRATCH
//     DB AND COMPARE THE DOCUMENT COUNTS OF THE FIVE ACCOUNT COLLECTIONS. THE ARCHIVE IS THE ONLY WAY BACK
//  3. RUN THE REPORT AND REVIEW IT WITH THE OWNER, CONFIRMING THE PRINTED Target. ONLY AFTER APPROVAL RUN
//     --apply --db <name> AND CONFIRM "Verify: ok". KEEP THE MANIFEST WITH THE BACKUP
//  4. MERGE TO main AND DEPLOY. NOTHING STOPS THE NEW BACKEND FROM STARTING ON UN-MIGRATED DATA: DO STEP 3 FIRST
//  5. SMOKE TEST A FEW ACCOUNTS OF EACH TYPE (HEADER TOTALS, ROW COUNT AND TOTALS, A DATE RANGE, PAGE 2), THEN LET USERS IN
//
//AFTER A CRASHED OR KILLED RUN: RE-RUN --apply --db <name> --manifest <A NEW PATH>, THEN
//--verify --manifest <THE FIRST RUN'S MANIFEST>.
//THE RE-RUN'S OWN MANIFEST ONLY LISTS THE ACCOUNTS IT MOVES, SO IT CAN NOT VERIFY THE ROWS OF THE FIRST RUN: IT MIGRATES
//THE REST, SAYS "Not verified" AND EXITS WITH 1 UNTIL THE FIRST MANIFEST IS VERIFIED. WITH NOTHING LEFT TO MIGRATE,
//--apply SAYS SO, REMINDS YOU TO RUN --verify --manifest <THE FIRST RUN'S MANIFEST> WHEN ROWS EXIST, AND EXITS WITH 0
//
//RECOVERY:
//  - BEFORE --apply: NOTHING HAS CHANGED, REDEPLOY THE PREVIOUS BUILD
//  - AFTER --apply, BEFORE USERS ARE BACK: mongorestore --drop THE FIVE ACCOUNT COLLECTIONS FROM THE ARCHIVE, DROP THE FIVE
//    TRANSACTION COLLECTIONS (NAMED IN REHEARSAL STEP 3) AND REDEPLOY THE PREVIOUS BUILD. THE OLD CODE MUST NEVER RUN
//    AGAINST MIGRATED DATA
//  - AFTER USERS ARE BACK: FIX FORWARD (A CODE FIX OR A REVIEWED DATA-REPAIR SCRIPT), NEVER A RESTORE
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import moment from "moment-timezone";
import { ledgers } from "../services/AccountLedgerService.js";
import { buildReport, applyMigration, verifyMigration } from "./lib/accountLedgerMigration.js";

//NODE APPLIES A RUNTIME TZ CHANGE TO EVERY LATER Date PARSE, SO THIS RUNS BEFORE ANY LEGACY DATE IS READ (SEE THE HEADER)
const BUSINESS_TZ = "Asia/Karachi";
process.env.TZ = BUSINESS_TZ;
console.log(`TZ: ${process.env.TZ}`);

const VALUE_FLAGS = { "--manifest": "a path", "--db": "a database name" };
const KNOWN_FLAGS = ["--apply", "--verify", ...Object.keys(VALUE_FLAGS)];
const OUTPUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "output");

const parseArgs = (args) => {
  const valueAt = Object.keys(VALUE_FLAGS)
    .map((flag) => args.indexOf(flag))
    .filter((at) => at !== -1)
    .map((at) => at + 1);
  const unknown = args.filter((arg, i) => !KNOWN_FLAGS.includes(arg) && !valueAt.includes(i));
  if (unknown.length) throw new Error(`Unknown arguments: ${unknown.join(" ")}`);
  const valueOf = (flag) => {
    const at = args.indexOf(flag);
    if (at === -1) return undefined;
    const value = args[at + 1];
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs ${VALUE_FLAGS[flag]}`);
    return value;
  };
  const options = {
    apply: args.includes("--apply"),
    verify: args.includes("--verify"),
    manifestPath: valueOf("--manifest"),
    db: valueOf("--db"),
  };
  if (options.apply && options.verify) throw new Error("Use --apply or --verify, not both");
  if (options.verify && !options.manifestPath) throw new Error("--verify needs --manifest <path>");
  return options;
};

//--apply WRITES ONLY WHEN THE OPERATOR HAS NAMED THE DATABASE IT IS CONNECTED TO. A --db GIVEN TO ANY OTHER RUN MUST MATCH TOO
const checkTarget = ({ apply, db }, target) => {
  if (apply && db === undefined) {
    throw new Error("Not applied: --apply needs --db <name>. Confirm the Target above, then pass its database name. Nothing was written.");
  }
  if (db !== undefined && db !== target) {
    throw new Error(`Not run: --db ${db} does not match the target database ${target}. Nothing was written.`);
  }
};

const printReport = ({ summary, problems, notices }) => {
  console.log("Account ledgers to migrate:");
  for (const [type, t] of Object.entries(summary)) {
    console.log(`  ${type}: ${t.accounts} accounts, ${t.entries} entries, debit ${t.sumDebit}, credit ${t.sumCredit}`);
  }
  console.log(`\n${notices.length} notices`);
  notices.forEach((notice) => console.log(`  - ${notice}`));
  console.log(`\n${problems.length} problems`);
  problems.forEach((problem) => console.log(`  - ${problem}`));
};

//NEVER OVERWRITES A MANIFEST: AFTER A CRASH THE FIRST RUN'S MANIFEST IS THE ONE TO VERIFY AGAINST
const saveManifest = (manifest, manifestPath) => {
  const file = manifestPath ?? path.join(OUTPUT_DIR, `account-ledger-manifest-${moment().format("YYYYMMDD-HHmmss")}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`${file} already exists: a manifest is never overwritten, pick another path`);
    throw error;
  }
  console.log(`\nManifest: ${file}`);
  return file;
};

const printVerify = ({ ok, failures }) => {
  console.log(ok ? "\nVerify: ok" : `\nVerify: FAILED (${failures.length})`);
  failures.forEach((failure) => console.log(`  - ${failure}`));
  if (!ok) process.exitCode = 1;
};

const countRows = async () => {
  let total = 0;
  for (const { txnModel } of Object.values(ledgers)) total += await txnModel.collection.countDocuments({});
  return total;
};

const run = async ({ apply, verify, manifestPath }) => {
  if (verify) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    console.log(`Verifying against ${manifestPath} (created ${manifest.createdAt})`);
    printVerify(await verifyMigration(manifest));
    return;
  }

  const report = await buildReport();
  printReport(report);
  if (report.problems.length) {
    process.exitCode = 1;
    if (apply) {
      console.log("\nNot applied: fix the problems above first.");
      return;
    }
  }
  const file = saveManifest(report.manifest, manifestPath);
  if (!apply) {
    console.log("\nReport only. Run again with --apply --db <name> to migrate.");
    return;
  }

  if (!report.manifest.accounts.length) {
    console.log("\nNothing to migrate: no account has its legacy field.");
    //THE ROWS COME FROM EARLIER RUNS, WHICH ONLY THE FIRST RUN'S MANIFEST COVERS
    const rows = await countRows();
    if (rows) console.log(`${rows} rows already migrated: verify them with --verify --manifest <the first run's manifest>`);
    return;
  }

  //ROWS ALREADY THERE COME FROM AN EARLIER (CRASHED) RUN, WHICH ONLY THAT RUN'S MANIFEST COVERS
  const earlierRows = await countRows();
  try {
    const { migrated } = await applyMigration({ manifest: report.manifest });
    console.log(`\nMigrated ${migrated} accounts`);
  } catch (error) {
    console.error(`\nApply stopped: ${error.message}`);
    console.error(`Fix the cause, run --apply --db <name> --manifest <a new path>, then verify with --verify --manifest ${file}`);
    process.exitCode = 1;
    return;
  }
  if (earlierRows) {
    console.log(`\nNot verified: ${earlierRows} rows from an earlier run are not in this run's manifest.`);
    console.log("Verify the whole migration with --verify --manifest <the first run's manifest>");
    process.exitCode = 1;
    return;
  }
  printVerify(await verifyMigration(report.manifest));
};

try {
  const options = parseArgs(process.argv.slice(2));
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set: run as MONGODB_URI="<uri>" node scripts/migrateAccountTransactions.js ...');
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  //HOST AND DATABASE NAME ONLY: NEVER THE URI, WHICH CAN HOLD CREDENTIALS
  console.log(`Target: ${mongoose.connection.host}/${mongoose.connection.name}`);
  checkTarget(options, mongoose.connection.name);
  await run(options);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
