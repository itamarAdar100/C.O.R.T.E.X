# Third-party notices

Parts of Cortex's computer control are ported from **NVIDIA-Labs Open Computer Agent (NOCA)**, https://github.com/NVIDIA/NOCA, commit `0807956d52a0da2664259973ceb5d1e9122dd00f`.

Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. Licensed under the Apache License, Version 2.0: [license](licenses/NOCA-LICENSE.txt), [notice](licenses/NOCA-NOTICE.txt).

The original is Python. It was rewritten in JavaScript and changed for Cortex:

| In Cortex | From NOCA (`controllers/computer_controller/`) |
|---|---|
| `src/main/uia.js` | `platforms/windows/semantic.py` |
| `src/main/winInput.js`: the window list, the check for permission prompts, sideways scrolling, held keys, letting go of keys after a failure | `platforms/windows/native.py`, `services/input_controller.py` |
| `src/main/control.js`: the checks before a step, reading a field back after filling it | `services/visual_preflight.py`, `platforms/windows/semantic.py` |
| `src/main/controlAgent.js`: some of the pilot's rules | `agent/src/noca_agent/profiles.py` (from the root of NOCA) |

The npm packages Cortex uses keep their own licenses, found in their folders in `node_modules`.
