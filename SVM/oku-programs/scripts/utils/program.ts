/**
 * The lite_psm `Program` client for a deployment.
 *
 * Built from the deployment file's program id, NOT from target/idl's
 * `address` (which is what `anchor.workspace.LitePsm` uses). The instruction
 * and account layout come from the IDL, which is identical for every build of
 * this source tree; the program id is per deployment instance
 * (`config/instance.ts`). So one build serves every instance, and a script can
 * never sign for a different program than the one whose PDAs it derives from
 * the same file (audit O-01).
 */

import * as fs from 'fs';
import * as path from 'path';
import { AnchorProvider, Program } from '@anchor-lang/core';
import type { LitePsm } from '../../target/types/lite_psm';
import type { DeploymentAddresses } from './addressBook';

export function loadLitePsmIdl(): any {
  const idlPath = path.join(process.cwd(), 'target', 'idl', 'lite_psm.json');
  if (!fs.existsSync(idlPath)) {
    throw new Error(`${idlPath} not found. Run \`anchor build\` first.`);
  }
  return JSON.parse(fs.readFileSync(idlPath, 'utf-8'));
}

/** `Program<LitePsm>` bound to `deployment.programs.litePsm`. */
export function litePsmProgram(
  deployment: Pick<DeploymentAddresses, 'programs'>,
  provider: AnchorProvider
): Program<LitePsm> {
  const id = deployment.programs?.litePsm;
  if (!id) throw new Error('Deployment has no programs.litePsm');
  return new Program({ ...loadLitePsmIdl(), address: id }, provider) as unknown as Program<LitePsm>;
}
