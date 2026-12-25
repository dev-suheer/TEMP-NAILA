import { useId } from "react";
import moment from "moment-timezone";
import { CiSearch } from "react-icons/ci";
import { FiArrowRight } from "react-icons/fi";
import { GrPowerReset } from "react-icons/gr";

export const emptyAccountFilters = {
  dateFrom: "",
  dateTo: "",
};

const dateInputClass =
  "w-[7.5rem] border-0 bg-transparent p-0 text-sm font-medium text-gray-900 focus:outline-none focus:ring-0 dark:text-white";

const AccountFilters = ({
  filters,
  onChange,
  onSearch,
  onReset,
  active = false,
}) => {
  const id = useId();

  const handleChange = (event) => {
    const { name, value } = event.target;
    onChange({
      ...filters,
      [name]: value,
    });
  };

  return (
    <div className="ml-auto flex items-center gap-2">
      <div
        className={`flex h-10 items-center gap-1.5 rounded border bg-white px-2.5 transition focus-within:border-gray-500 dark:bg-gray-700 ${
          active
            ? "border-gray-900 dark:border-gray-200"
            : "border-gray-300 dark:border-gray-500"
        }`}
      >
        <label htmlFor={`${id}-from`} className="sr-only">
          From date
        </label>
        <input
          id={`${id}-from`}
          type="date"
          name="dateFrom"
          className={dateInputClass}
          value={filters.dateFrom}
          onChange={handleChange}
        />
        <FiArrowRight
          aria-hidden="true"
          size={14}
          className="shrink-0 text-gray-400"
        />
        <label htmlFor={`${id}-to`} className="sr-only">
          To date
        </label>
        <input
          id={`${id}-to`}
          type="date"
          name="dateTo"
          className={dateInputClass}
          value={filters.dateTo}
          onChange={handleChange}
        />
      </div>

      <button
        type="button"
        onClick={onSearch}
        aria-label="Apply date filter"
        title="Search"
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded bg-[#252525] text-white transition hover:bg-gray-700 dark:bg-gray-200 dark:text-gray-800"
      >
        <CiSearch size={18} />
      </button>

      <button
        type="button"
        onClick={onReset}
        aria-label="Clear date filter"
        title="Reset"
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded border border-gray-300 bg-white text-gray-900 transition hover:bg-gray-100 dark:border-gray-500 dark:bg-gray-600 dark:text-white"
      >
        <GrPowerReset size={16} />
      </button>
    </div>
  );
};

// Filter dates are plain "YYYY-MM-DD" days, so format them as-is: converting
// to a time zone could shift the day.
const formatFilterDate = (value) => {
  const date = moment(value, "YYYY-MM-DD", true);
  return date.isValid() ? date.format("DD MMM YYYY") : "";
};

// Matches how the filter is applied: a single date means that one day, and a
// reversed range is taken in order.
const describeRange = (dateFrom, dateTo) => {
  let from = formatFilterDate(dateFrom);
  let to = formatFilterDate(dateTo);
  if (from && to && from !== to) {
    if (dateFrom > dateTo) [from, to] = [to, from];
    return `between ${from} and ${to}`;
  }
  const day = from || to;
  return day ? `on ${day}` : "";
};

export const FilteredAccountTotals = ({
  show,
  debit = 0,
  credit = 0,
  count = 0,
  dateFrom = "",
  dateTo = "",
}) => {
  if (!show) return null;

  const range = describeRange(dateFrom, dateTo);

  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-md border border-gray-200 bg-gray-50 px-4 py-2 text-[13px] text-gray-600 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300">
      <p>
        <span className="font-semibold text-gray-900 dark:text-white">
          {count} transaction{count === 1 ? "" : "s"}
        </span>
        {range && ` ${range}`}
      </p>
      <p className="flex gap-5">
        <span>
          Debit{" "}
          <span className="font-semibold text-red-600 dark:text-red-400">
            {debit}
          </span>
        </span>
        <span>
          Credit{" "}
          <span className="font-semibold text-green-700 dark:text-green-400">
            {credit}
          </span>
        </span>
      </p>
    </div>
  );
};

export default AccountFilters;
