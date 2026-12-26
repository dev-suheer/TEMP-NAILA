import { useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { FiDownload } from "react-icons/fi";
import ButtonSpinner from "../Common/button/ButtonSpinner";

const fileNameFrom = (disposition) =>
  disposition?.match(/filename="(.+)"/)?.[1] || "statement.pdf";

const saveFile = (blob, fileName) => {
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => window.URL.revokeObjectURL(url), 1000);
};

const errorMessage = async (error) => {
  try {
    const body = JSON.parse(await error.response.data.text());
    return typeof body === "string" ? body : body.error || body.message;
  } catch {
    return null;
  }
};

const LedgerPdfButton = ({ url, dateFrom = "", dateTo = "" }) => {
  const [loading, setLoading] = useState(false);

  const handleDownload = async () => {
    setLoading(true);
    try {
      const params = {};
      if (dateFrom) params.dateFrom = dateFrom;
      if (dateTo) params.dateTo = dateTo;
      const response = await axios.get(url, { params, responseType: "blob" });
      saveFile(response.data, fileNameFrom(response.headers["content-disposition"]));
    } catch (error) {
      toast.error((await errorMessage(error)) || "Couldn't download the PDF");
    } finally {
      setLoading(false);
    }
  };

  return (
    <button
      type="button"
      onClick={handleDownload}
      disabled={loading}
      aria-busy={loading}
      aria-label="Download PDF"
      title="Download PDF"
      className="flex h-10 w-10 shrink-0 items-center justify-center rounded border border-gray-300 bg-white text-gray-900 transition hover:bg-gray-100 disabled:cursor-progress disabled:opacity-70 dark:border-gray-500 dark:bg-gray-600 dark:text-white"
    >
      {loading ? <ButtonSpinner /> : <FiDownload size={16} />}
    </button>
  );
};

export default LedgerPdfButton;
