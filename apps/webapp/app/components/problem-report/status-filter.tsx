/**
 * Problem Report Status Filter
 *
 * The Open / Resolved / All reports select on the Problem reports list. The
 * choice lives in the URL as `?status=`; the default view (open) keeps the
 * URL clean.
 *
 * @see {@link file://../../modules/problem-report/status-filter.ts}
 */
import { useNavigation } from "react-router";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/forms/select";
import { useSearchParams } from "~/hooks/search-params";
import {
  DEFAULT_PROBLEM_REPORT_STATUS_FILTER,
  PROBLEM_REPORT_STATUS_FILTERS,
  PROBLEM_REPORT_STATUS_FILTER_LABELS,
  parseProblemReportStatusFilter,
} from "~/modules/problem-report/status-filter";
import { isFormProcessing } from "~/utils/form";

/** The select. Reads and writes the `status` search param. */
export function ProblemReportStatusFilter() {
  const navigation = useNavigation();
  const disabled = isFormProcessing(navigation.state);
  const [searchParams, setSearchParams] = useSearchParams();
  const status = parseProblemReportStatusFilter(searchParams.get("status"));

  function handleValueChange(value: string) {
    setSearchParams((prev) => {
      if (value === DEFAULT_PROBLEM_REPORT_STATUS_FILTER) {
        prev.delete("status");
      } else {
        prev.set("status", value);
      }
      // A page number from the previous view can point past the end of this
      // one.
      prev.delete("page");
      return prev;
    });
  }

  return (
    <div className="w-full md:w-auto">
      <Select
        name="status"
        value={status}
        onValueChange={handleValueChange}
        disabled={disabled}
      >
        <SelectTrigger
          aria-label="Filter by status"
          className="mt-2 px-3.5 py-2 text-left text-base text-gray-500 md:mt-0 md:max-w-fit"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent
          position="popper"
          className="w-full min-w-[300px] p-0"
          align="start"
        >
          <div className="max-h-[320px] overflow-auto">
            {PROBLEM_REPORT_STATUS_FILTERS.map((value) => (
              <SelectItem
                value={value}
                key={value}
                className="rounded-none border-b border-gray-200 px-6 py-4 pr-[5px]"
              >
                <span className="mr-4 block text-[14px] text-gray-700">
                  {PROBLEM_REPORT_STATUS_FILTER_LABELS[value]}
                </span>
              </SelectItem>
            ))}
          </div>
        </SelectContent>
      </Select>
    </div>
  );
}
