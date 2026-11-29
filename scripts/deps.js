#!/usr/bin/env node
'use strict';

// Makes sure the app's dependencies are on disk before the Homey CLI is handed
// the app. The CLI checks the production dependency tree itself and refuses to
// build without it, with an error that names npm rather than what is missing:
//
//   Command failed: npm ls --parseable --all --only=prod
//   npm error missing: md5@^2.2.1, required by app.picnic@3.7.0
//   Error: This error may be fixed by running `npm install` in your app.
//
// A fresh clone is exactly that state, so every script here that goes on to
// call the CLI runs this first. The development dependencies count too: the
// CLI builds the app by compiling its TypeScript, and the compiler is one.
//
// Not TypeScript, like scripts/homey-release.js: it runs before what runs
// TypeScript has been installed.
//
// Deliberately not "npm install every time": that would need the registry on
// every run, and a laptop on a train would then be unable to start an app
// whose dependencies are all sitting right there.

const { execSync, spawnSync } = require('child_process');
const path = require('path');

const appPath = path.join(__dirname, '..');

// npm is run through the shell, as one command line. On Windows npm is a
// batch file (npm.cmd), and Node refuses to start a batch file without a
// shell (EINVAL, since the fix for CVE-2024-27980). Handing the shell the
// arguments separately is deprecated, hence whole command lines.

function dependenciesAreInstalled() {
  try {
    // the question the CLI asks, about the development dependencies as well
    execSync('npm ls --parseable --all', { cwd: appPath, stdio: 'ignore' });
    return true;
  } catch (exception) {
    return false;
  }
}

if (dependenciesAreInstalled()) process.exit(0);

console.log('Installing the app dependencies, the Homey CLI needs them to build the app...');

const install = spawnSync('npm install', { cwd: appPath, stdio: 'inherit', shell: true });

if (install.status !== 0) {
  console.error('`npm install` did not finish. The Homey CLI cannot build the app without it.');
  process.exit(install.status === null ? 1 : install.status);
}
