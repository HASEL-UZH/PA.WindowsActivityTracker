# WindowsActivityTracker for Typescript

This tracker can be used to listen to active window changes on any platform (MacOS, Windows, and Linux)

## How to use

Use Node.js 20.17 or later in the 20.x line, or Node.js 22.9 or later, for the native build dependencies.

Add this git repository to your project as a git submodule

```
git submodule add https://github.com/HASEL-UZH/PA.WindowsActivityTracker
```

Install the package by adding to package.json and running npm install

```
npm i ./PA.WindowsActivityTracker/typescript
```

The simplest example looks as follows

```ts
import { WindowsActivityTracker } from "windows-activity-tracker";

const tracker = new WindowsActivityTracker(function (activeWin) {
  console.log(activeWin);
});

tracker.start();
```

## Platform specific notes

The url field on the ActiveWindow class is currently only supported on MacOS.

On macOS, the tracker queries a long-lived helper process (`native/macos/active-window.swift`) instead of spawning get-windows on every check. On recent macOS versions, WindowServer leaks a mach port for every short-lived process that lists windows. Polling get-windows every second leaks thousands of ports per hour, until the kernel kills WindowServer and logs the user out. `npm run build` compiles the helper to `bin/active-window`, which needs the Xcode command line tools (`xcode-select --install`). If the helper is missing, the tracker falls back to get-windows. If you package the tracker in an Electron app with asar, unpack `bin/**` (`asarUnpack`), because it is spawned as a child process.

## Known Issues

## Thanks

Huge thanks to the maintainers of active-win: https://github.com/sindresorhus/active-win
