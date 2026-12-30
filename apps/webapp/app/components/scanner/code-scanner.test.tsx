import { forwardRef } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type * as CodeScannerModule from "~/components/scanner/code-scanner";
import { handleDetection } from "~/components/scanner/utils";

type WebcamMockProps = {
  onUserMedia?: () => void;
  onUserMediaError?: (error: unknown) => void;
  videoConstraints?: MediaTrackConstraints;
};

const webcamMockProps: { current: WebcamMockProps | null } = { current: null };

// why: testing scanner logic without requiring actual camera hardware access
vi.mock("react-webcam", () => {
  const MockWebcam = forwardRef<HTMLVideoElement, WebcamMockProps>(
    (props, _ref) => {
      if (props) {
        webcamMockProps.current = props;
      }
      return null;
    }
  );
  MockWebcam.displayName = "MockWebcam";

  return {
    __esModule: true,
    default: MockWebcam,
  };
});

// why: isolating scanner logic from success animation rendering
vi.mock("~/components/scanner/success-animation", () => ({
  __esModule: true,
  default: () => null,
}));

// why: testing scanner input parsing separately from QR code detection logic
vi.mock("~/components/scanner/utils", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as Record<string, unknown>),
    handleDetection: vi.fn().mockResolvedValue(undefined),
  };
});

let CodeScanner: typeof CodeScannerModule.CodeScanner;
let handleScannerInputValue: typeof CodeScannerModule.handleScannerInputValue;

const originalNavigator = globalThis.navigator;

beforeAll(async () => {
  const module = await import("~/components/scanner/code-scanner");
  CodeScanner = module.CodeScanner;
  handleScannerInputValue = module.handleScannerInputValue;
});

beforeEach(() => {
  // Ensure navigator.mediaDevices is available for tests that rely on it
  const existingNavigator = globalThis.navigator ?? ({} as Navigator);
  const navigatorWithMediaDevices = {
    ...existingNavigator,
    mediaDevices: {
      enumerateDevices: vi.fn().mockResolvedValue([]),
    },
  } as unknown as Navigator;

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: navigatorWithMediaDevices,
  });
});

afterEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: originalNavigator,
  });
  webcamMockProps.current = null;
});

describe("handleScannerInputValue", () => {
  it("triggers a SAM ID detection when the value matches the pattern", async () => {
    const onSuccess = vi.fn();

    const processed = await handleScannerInputValue!({
      rawValue: "sam-0012",
      paused: false,
      onCodeDetectionSuccess: onSuccess,
      allowNonShelfCodes: false,
    });

    expect(processed).toBe(true);
    expect(onSuccess).toHaveBeenCalledWith({
      value: "SAM-0012",
      type: "samId",
    });
    expect(handleDetection).not.toHaveBeenCalled();
  });

  it("returns false and skips detection when the scanner is paused", async () => {
    const onSuccess = vi.fn();

    const processed = await handleScannerInputValue!({
      rawValue: "sam-0012",
      paused: true,
      onCodeDetectionSuccess: onSuccess,
      allowNonShelfCodes: false,
    });

    expect(processed).toBe(false);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(handleDetection).not.toHaveBeenCalled();
  });

  it("delegates to handleDetection for non SAM inputs", async () => {
    const onSuccess = vi.fn();

    const processed = await handleScannerInputValue!({
      rawValue: "QR123",
      paused: false,
      onCodeDetectionSuccess: onSuccess,
      allowNonShelfCodes: false,
    });

    expect(processed).toBe(true);
    expect(handleDetection).toHaveBeenCalledWith({
      result: "QR123",
      onCodeDetectionSuccess: onSuccess,
      allowNonShelfCodes: false,
      paused: false,
    });
  });
});

/** Renders the scanner with its mode switch (no forced mode). */
function renderScanner() {
  const Scanner = CodeScanner!;
  return render(
    <MemoryRouter>
      <Scanner
        onCodeDetectionSuccess={() => {}}
        paused={false}
        setPaused={() => {}}
        scanMessage=""
        errorMessage=""
      />
    </MemoryRouter>
  );
}

/** Sets the window width the scanner reads for its default mode. */
function setWindowWidth(value: number) {
  // why: the switch and the default mode follow the window width
  Object.defineProperty(window, "innerWidth", { configurable: true, value });
}

describe("CodeScanner", () => {
  it("shows a custom error title when provided", () => {
    const Scanner = CodeScanner!;

    render(
      <Scanner
        onCodeDetectionSuccess={() => {}}
        paused
        setPaused={() => {}}
        scanMessage=""
        errorMessage="Unable to find SAM ID"
        errorTitle="SAM ID not found"
        forceMode="scanner"
        allowNonShelfCodes
      />
    );

    expect(screen.getByText("SAM ID not found")).toBeInTheDocument();
    expect(screen.getByText("Unable to find SAM ID")).toBeInTheDocument();
  });

  it("announces the error title and message, without the retry button", () => {
    const Scanner = CodeScanner!;

    render(
      <Scanner
        onCodeDetectionSuccess={() => {}}
        paused
        setPaused={() => {}}
        scanMessage=""
        errorMessage="Unable to find SAM ID"
        errorTitle="SAM ID not found"
        forceMode="scanner"
        allowNonShelfCodes
      />
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("SAM ID not found");
    expect(alert).toHaveTextContent("Unable to find SAM ID");
    expect(alert).not.toHaveTextContent("Scan again");
  });

  it("retries camera initialization with a back camera device when facingMode fails", async () => {
    const enumerateDevicesMock = vi
      .spyOn(globalThis.navigator.mediaDevices, "enumerateDevices")
      .mockResolvedValue([
        {
          deviceId: "front-camera",
          kind: "videoinput",
          label: "Front Camera",
          groupId: "group-1",
          toJSON() {
            return this;
          },
        } as MediaDeviceInfo,
        {
          deviceId: "back-camera",
          kind: "videoinput",
          label: "Ultra Wide Back Camera",
          groupId: "group-1",
          toJSON() {
            return this;
          },
        } as MediaDeviceInfo,
      ]);

    const Scanner = CodeScanner!;

    render(
      <Scanner
        onCodeDetectionSuccess={() => {}}
        paused={false}
        setPaused={() => {}}
        scanMessage=""
        errorMessage=""
        forceMode="camera"
        allowNonShelfCodes
      />
    );

    await waitFor(() => {
      expect(webcamMockProps.current).toBeTruthy();
    });

    expect(webcamMockProps.current?.videoConstraints).toEqual({
      facingMode: "environment",
    });

    const initialError = {
      name: "OverconstrainedError",
      message: "Requested device not found",
    } satisfies Pick<DOMException, "name" | "message">;

    await act(async () => {
      await Promise.resolve(
        webcamMockProps.current?.onUserMediaError?.(initialError)
      );
    });

    await waitFor(() => {
      expect(webcamMockProps.current?.videoConstraints).toEqual({
        deviceId: "back-camera",
      });
    });

    expect(enumerateDevicesMock).toHaveBeenCalled();
    expect(screen.queryByText(/Camera error/i)).not.toBeInTheDocument();
  });

  it("marks its top bar so the drawer can measure it", () => {
    const { container } = renderScanner();

    // `BaseDrawer` finds the bar by this attribute to keep its handle below it.
    const topBar = container.querySelector<HTMLElement>(
      "[data-scanner-controls]"
    );
    expect(topBar).toContainElement(
      screen.getByRole("tab", { name: "Camera" })
    );
  });

  /**
   * A phone or a rugged handheld with a built-in scanner types codes like a
   * keyboard, so it needs Scanner mode as much as a laptop does.
   */
  describe("mode switch at phone width", () => {
    const originalWidth = window.innerWidth;

    beforeEach(() => {
      window.localStorage.clear();
      setWindowWidth(375);
    });

    afterEach(() => {
      setWindowWidth(originalWidth);
      window.localStorage.clear();
    });

    it("offers Scanner mode and remembers the pick for the next scan page", async () => {
      const { unmount } = renderScanner();

      // A phone opens on the camera, with the switch next to it.
      await waitFor(() => expect(webcamMockProps.current).toBeTruthy());
      act(() => webcamMockProps.current?.onUserMedia?.());
      const scannerTab = screen.getByRole("tab", { name: "Scanner" });

      await userEvent.setup().click(scannerTab);

      expect(screen.getByRole("textbox")).toHaveAttribute("name", "code");
      unmount();

      // The next scan page opens in Scanner mode without asking again.
      renderScanner();
      expect(screen.getByRole("textbox")).toHaveAttribute("name", "code");
      expect(screen.getByRole("tab", { name: "Scanner" })).toHaveAttribute(
        "aria-selected",
        "true"
      );
    });
  });

  /** Which mode a scan page opens in: a saved pick first, then the width. */
  describe("starting mode", () => {
    const originalWidth = window.innerWidth;

    beforeEach(() => {
      window.localStorage.clear();
      setWindowWidth(1280);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      setWindowWidth(originalWidth);
      window.localStorage.clear();
    });

    /** The mode the scanner rendered, from its `data-mode` attribute. */
    function renderedMode(container: HTMLElement) {
      return container.querySelector("[data-mode]")?.getAttribute("data-mode");
    }

    it("opens a wide screen with no saved pick in Scanner mode", () => {
      const { container } = renderScanner();

      expect(renderedMode(container)).toBe("scanner");
      expect(screen.getByRole("textbox")).toHaveAttribute("name", "code");
    });

    it("opens a wide screen in Camera mode when Camera was the saved pick", async () => {
      window.localStorage.setItem("shelf.scannerMode", "camera");

      const { container } = renderScanner();

      expect(renderedMode(container)).toBe("camera");
      await waitFor(() => expect(webcamMockProps.current).toBeTruthy());
    });

    it("keeps a forced mode over the saved pick, and saves nothing", async () => {
      window.localStorage.setItem("shelf.scannerMode", "scanner");
      const Scanner = CodeScanner!;

      const { container } = render(
        <MemoryRouter>
          <Scanner
            onCodeDetectionSuccess={() => {}}
            paused={false}
            setPaused={() => {}}
            scanMessage=""
            errorMessage=""
            forceMode="camera"
          />
        </MemoryRouter>
      );

      expect(renderedMode(container)).toBe("camera");
      expect(screen.queryByRole("tab")).not.toBeInTheDocument();
      await waitFor(() => expect(webcamMockProps.current).toBeTruthy());
      expect(window.localStorage.getItem("shelf.scannerMode")).toBe("scanner");
    });

    it("falls back to the width default when storage throws", () => {
      // why: a private window or blocked site data makes storage throw
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("blocked");
      });

      const { container } = renderScanner();

      expect(renderedMode(container)).toBe("scanner");
    });
  });
});
