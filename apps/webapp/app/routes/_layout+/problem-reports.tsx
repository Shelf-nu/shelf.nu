/**
 * Problem reports (layout).
 *
 * Holds the breadcrumb and the error boundary for the Problem reports pages.
 *
 * @see {@link file://./problem-reports._index.tsx}
 */
import { Link, Outlet } from "react-router";
import { ErrorContent } from "~/components/errors";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";

/** The page title, until the list supplies its own. */
export const meta = () => [{ title: appendToMetaTitle("Problem reports") }];

/** Nothing to load: the list route below reads the reports. */
export function loader() {
  return null;
}

/** The breadcrumb every Problem reports page starts with. */
export const handle = {
  breadcrumb: () => <Link to="/problem-reports">Problem reports</Link>,
};

/** Renders the matched child route. */
export default function ProblemReportsPage() {
  return <Outlet />;
}

/** Shows a refusal or failure of any Problem reports page, 403 included. */
export const ErrorBoundary = () => <ErrorContent />;
