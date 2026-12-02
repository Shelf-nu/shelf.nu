/**
 * Issues (layout).
 *
 * Holds the breadcrumb and the error boundary for the Issues pages.
 *
 * @see {@link file://./problem-reports._index.tsx}
 */
import { Link, Outlet } from "react-router";
import { ErrorContent } from "~/components/errors";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";

/** The page title, until the list supplies its own. */
export const meta = () => [{ title: appendToMetaTitle("Issues") }];

/** Nothing to load: the list route below reads the reports. */
export function loader() {
  return null;
}

/** The breadcrumb every Issues page starts with. */
export const handle = {
  breadcrumb: () => <Link to="/problem-reports">Issues</Link>,
};

/** Renders the matched child route. */
export default function ProblemReportsPage() {
  return <Outlet />;
}

/** Shows a refusal or failure of any Issues page, 403 included. */
export const ErrorBoundary = () => <ErrorContent />;
