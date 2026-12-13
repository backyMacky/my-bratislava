/** Headed Chromium with the real GPU. On WSL it routes GL through d3d12; on a Mac it uses Metal (ANGLE's GL path falls back to
 * SwiftShader there, about 1 frame a second); LB_LIBS adds a folder of shared libraries if needed. */
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const wsl = existsSync('/dev/dxg'), mac = process.platform === 'darwin', win = process.platform === 'win32', headless = process.env.LB_HEADLESS === '1', libs = process.env.LB_LIBS ?? fileURLToPath(new URL('../../.geo/chromelibs/usr/lib/x86_64-linux-gnu', import.meta.url));
export const launch = (w = 1600, h = 900, extra = []) => chromium.launch({ channel: 'chromium', headless, args: [mac ? '--use-angle=metal' : win ? '--use-angle=d3d11' : '--use-angle=gl', '--ignore-gpu-blocklist', '--no-sandbox', `--window-size=${w},${h}`, ...extra], env: { ...process.env, ...(wsl ? { GALLIUM_DRIVER: 'd3d12', MESA_D3D12_DEFAULT_ADAPTER_NAME: 'NVIDIA', MESA_LOADER_DRIVER_OVERRIDE: 'd3d12' } : {}), LD_LIBRARY_PATH: [existsSync(libs) ? libs : '', wsl ? '/usr/lib/wsl/lib' : '', process.env.LD_LIBRARY_PATH ?? ''].filter(Boolean).join(':') } });
