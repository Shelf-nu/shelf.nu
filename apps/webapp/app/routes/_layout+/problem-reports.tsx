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

export const meta = () => [{ title: appendToMetaTitle("Problem reports") }];

export function loader() {
  return null;
}

export const handle = {
  breadcrumb: () => <Link to="/problem-reports">Problem reports</Link>,
};

export default function ProblemReportsPage() {
  return <Outlet />;
}

export const ErrorBoundary = () => <ErrorContent />;
