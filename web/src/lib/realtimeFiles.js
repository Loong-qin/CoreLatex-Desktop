import * as client from './collabClient.js';
import { yCollab } from 'y-codemirror.next';
export * as commentTools from './reviewDecorations.js';

export const collaboration = { ...client, yCollab };
export const desktopFiles = null;
export const pendingProjectEdits = (...args) => client.pendingProjectEdits(...args);
