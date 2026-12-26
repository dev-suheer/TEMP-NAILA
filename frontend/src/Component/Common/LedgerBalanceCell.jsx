import moment from "moment-timezone";
import { Tooltip } from "flowbite-react";
import { MdInfoOutline } from "react-icons/md";
import { formatReadableDateTime } from "../../Utils/Common";

const showAmount = (value) => (value === null || value === undefined ? "-" : value);

// The server works out runningBalance from the entries in list order. `balance`
// is the snapshot saved with the entry. A back-dated entry (made on a later day
// than its date) gets an icon whose tooltip shows that snapshot and when the
// entry was made. Snapshots are not compared with the running balance: a bill
// saved with a payment stores the after-payment total on both rows, so they
// differ on ordinary rows too.
const LedgerBalanceCell = ({ row }) => {
  const { runningBalance, balance, createdAt, day } = row;
  const enteredDay = createdAt ? moment(createdAt).tz("Asia/Karachi").format("YYYY-MM-DD") : null;
  const backDated = Boolean(day && enteredDay && enteredDay !== day);

  if (!backDated) return <span>{showAmount(runningBalance)}</span>;

  const hasBalance = runningBalance !== null && runningBalance !== undefined;
  const details = (
    <div className="space-y-1 text-xs font-normal">
      {hasBalance && <p>Balance when entered: {showAmount(balance)}</p>}
      <p>Entered on: {formatReadableDateTime(createdAt)}</p>
    </div>
  );

  return (
    <span className="inline-flex items-center gap-1">
      {showAmount(runningBalance)}
      <Tooltip content={details} placement="top">
        <MdInfoOutline
          aria-label="Balance details"
          className="h-4 w-4 cursor-help text-gray-400 dark:text-gray-300"
        />
      </Tooltip>
    </span>
  );
};

export default LedgerBalanceCell;
