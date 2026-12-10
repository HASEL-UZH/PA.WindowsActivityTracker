// Long-lived macOS helper that reports the active window.
//
// Why this exists: on recent macOS versions, WindowServer leaks a mach port for every short-lived
// process that calls CGWindowListCopyWindowInfo. get-windows spawns a new process for every
// activeWindow() call, so polling it once per second leaks ~3,600 ports per hour inside
// WindowServer. Once WindowServer reaches its port limit, the kernel kills it, which logs the
// user out (it looks like the Mac restarted). Querying from one long-lived process does not leak.
//
// Protocol: the helper reads one line from stdin per request and answers with one JSON line on
// stdout. The JSON has the same shape as get-windows' macOS output (or `null` when there is no
// active window), or `{"error": "..."}` when a permission is missing. The helper exits when stdin
// is closed, so it never outlives the tracker.
//
// Window inspection is adapted from get-windows (https://github.com/sindresorhus/get-windows,
// MIT License, Copyright (c) Sindre Sorhus), Sources/GetWindowsCLI/main.swift.

import AppKit

let disableAccessibilityPermission = CommandLine.arguments.contains("--no-accessibility-permission")
let disableScreenRecordingPermission = CommandLine.arguments.contains("--no-screen-recording-permission")

func activeBrowserTabURLAppleScriptCommand(_ appId: String) -> String? {
	switch appId {
	case "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary", "com.brave.Browser", "com.brave.Browser.beta", "com.brave.Browser.nightly", "com.microsoft.edgemac", "com.microsoft.edgemac.Beta", "com.microsoft.edgemac.Dev", "com.microsoft.edgemac.Canary", "com.mighty.app", "com.ghostbrowser.gb1", "com.bookry.wavebox", "com.pushplaylabs.sidekick", "com.operasoftware.Opera", "com.operasoftware.OperaNext", "com.operasoftware.OperaDeveloper", "com.operasoftware.OperaGX", "com.vivaldi.Vivaldi", "company.thebrowser.Browser":
		return "tell app id \"\(appId)\" to get the URL of active tab of front window"
	case "com.apple.Safari", "com.apple.SafariTechnologyPreview":
		return "tell app id \"\(appId)\" to get URL of front document"
	default:
		return nil
	}
}

func runAppleScript(source: String) -> String? {
	NSAppleScript(source: source)?.executeAndReturnError(nil).stringValue
}

func windowInformation(window: [String: Any], windowOwnerPID: pid_t) -> [String: Any]? {
	// Skip transparent windows, like with Chrome.
	if (window[kCGWindowAlpha as String] as? Double ?? 1) == 0 {
		return nil
	}

	guard
		let boundsDictionary = window[kCGWindowBounds as String],
		let bounds = CGRect(dictionaryRepresentation: boundsDictionary as! CFDictionary)
	else {
		return nil
	}

	// Skip tiny windows, like the Chrome link hover statusbar.
	let minWinSize: CGFloat = 50
	if bounds.width < minWinSize || bounds.height < minWinSize {
		return nil
	}

	guard let app = NSRunningApplication(processIdentifier: windowOwnerPID) else {
		return nil
	}

	if app.bundleIdentifier == "com.apple.dock" {
		return nil
	}

	let appName = window[kCGWindowOwnerName as String] as? String ?? app.bundleIdentifier ?? "<Unknown>"
	let windowTitle = disableScreenRecordingPermission ? "" : window[kCGWindowName as String] as? String ?? ""

	var output: [String: Any] = [
		"platform": "macos",
		"title": windowTitle,
		"id": window[kCGWindowNumber as String] as? Int ?? 0,
		"bounds": [
			"x": bounds.origin.x,
			"y": bounds.origin.y,
			"width": bounds.width,
			"height": bounds.height
		],
		"owner": [
			"name": appName,
			"processId": windowOwnerPID,
			"bundleId": app.bundleIdentifier ?? "",
			"path": app.bundleURL?.path ?? ""
		],
		"memoryUsage": window[kCGWindowMemoryUsage as String] as? Int ?? 0
	]

	// Get the URL of the active tab if the active window is a supported browser.
	if
		!disableAccessibilityPermission,
		let bundleIdentifier = app.bundleIdentifier,
		let script = activeBrowserTabURLAppleScriptCommand(bundleIdentifier),
		let url = runAppleScript(source: script)
	{
		output["url"] = url
	}

	return output
}

// Permission prompts are shown at most once per helper process, like get-windows did once per call.
var hasPromptedForAccessibility = false
var hasPromptedForScreenRecording = false

func checkPermissions() -> String? {
	if !disableAccessibilityPermission {
		let prompt = !hasPromptedForAccessibility
		hasPromptedForAccessibility = true
		if !AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": prompt] as CFDictionary) {
			return "get-windows requires the accessibility permission in “System Settings › Privacy & Security › Accessibility”."
		}
	}

	// CGPreflightScreenCaptureAccess only reads the permission state. get-windows created a
	// CGDisplayStream for this check, which is obsolete since macOS 15.
	if !disableScreenRecordingPermission, !CGPreflightScreenCaptureAccess() {
		if !hasPromptedForScreenRecording {
			hasPromptedForScreenRecording = true
			CGRequestScreenCaptureAccess()
		}
		return "get-windows requires the screen recording permission in “System Settings › Privacy & Security › Screen Recording”."
	}

	return nil
}

func activeWindow() -> Any {
	if let error = checkPermissions() {
		return ["error": error]
	}

	guard
		let frontmostAppPID = NSWorkspace.shared.frontmostApplication?.processIdentifier,
		let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
	else {
		return NSNull()
	}

	for window in windows {
		guard
			let windowOwnerPID = window[kCGWindowOwnerPID as String] as? pid_t,
			windowOwnerPID == frontmostAppPID
		else {
			continue
		}

		if let information = windowInformation(window: window, windowOwnerPID: windowOwnerPID) {
			return information
		}
	}

	return NSNull()
}

func jsonLine(_ value: Any) -> String {
	guard
		let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
		let string = String(data: data, encoding: .utf8)
	else {
		return "null"
	}

	return string
}

setvbuf(stdout, nil, _IOLBF, 0)

// NSWorkspace only updates frontmostApplication while the main run loop runs. A helper that just
// blocks on stdin keeps reporting whichever app was frontmost when it started. So stdin is read on a
// background thread, and each query runs on the main thread, which keeps the run loop going. This
// also runs the AppleScript URL lookup on the main thread, as NSAppleScript expects.
Thread.detachNewThread {
	while readLine() != nil {
		let line = DispatchQueue.main.sync { autoreleasepool { jsonLine(activeWindow()) } }
		print(line)
		fflush(stdout)
	}
	exit(0)
}

RunLoop.main.run()
