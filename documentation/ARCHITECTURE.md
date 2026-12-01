# Architecture Documentation

## Overview

Future Screenshots (also known as Chronomaps) is an AI-powered participatory mapping platform that enables users to capture, scan, and discuss their visions for the future of specific locations. The platform combines real-time image processing, AI-powered conversation, and geospatial visualization to facilitate collaborative workshops and community engagement around urban planning and development.

### Core Technologies

- **Frontend:** Angular 19.2 with TypeScript 5.7.2, using standalone components and signals
- **Backend:** Firebase (Firestore) + Google Cloud Functions (Python)
- **Image Processing:** OpenCV (cv.js) + jscanify for document detection
- **Mapping:** Leaflet 1.9.4 for 2D interactive maps
- **3D Visualization:** Three.js 0.179.1 for immersive showcases
- **Internationalization:** Angular i18n (English, Hebrew, Dutch)
- **Rendering:** Server-Side Rendering (SSR) with Angular Universal

## System Architecture

### High-Level Architecture Diagram

```
┌─────────────────────────────────────────────────────────────────┐
│                        Client (Browser)                          │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │              Angular 19 Application                       │  │
│  │  ┌────────────┐  ┌────────────┐  ┌────────────┐         │  │
│  │  │  Scanner   │  │  Discuss   │  │  Showcase  │         │  │
│  │  │ Component  │  │ Component  │  │ Component  │         │  │
│  │  └────────────┘  └────────────┘  └────────────┘         │  │
│  │                                                            │  │
│  │  ┌────────────────────────────────────────────────────┐  │  │
│  │  │        Client-Side Processing                       │  │  │
│  │  │  - OpenCV (document detection)                      │  │  │
│  │  │  - jscanify (corner detection & perspective)        │  │  │
│  │  │  - Leaflet (interactive maps)                       │  │  │
│  │  │  - Three.js (3D visualization)                      │  │  │
│  │  └────────────────────────────────────────────────────┘  │  │
│  │                                                            │  │
│  │  ┌────────────────────────────────────────────────────┐  │  │
│  │  │          State Management (Signals)                 │  │  │
│  │  │  - StateService (global UI state)                   │  │  │
│  │  │  - ApiService (workspace/item management)           │  │  │
│  │  │  - AuthService (authentication)                     │  │  │
│  │  └────────────────────────────────────────────────────┘  │  │
│  └──────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
                              │
                              │ HTTPS / API Calls
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                    Backend Services                              │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │              Firebase Platform                            │  │
│  │  ┌────────────┐  ┌────────────┐  ┌────────────┐         │  │
│  │  │ Firestore  │  │    Auth    │  │  Hosting   │         │  │
│  │  │  Database  │  │            │  │            │         │  │
│  │  └────────────┘  └────────────┘  └────────────┘         │  │
│  └──────────────────────────────────────────────────────────┘  │
│                                                                  │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │        Google Cloud Functions (Python)                    │  │
│  │  - Workspace API endpoints                                │  │
│  │  - Item creation/update                                   │  │
│  │  - Screenshot processing                                  │  │
│  │  - AI conversation streaming                              │  │
│  └──────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
```

## Components

### Frontend Components

The application uses Angular standalone components organized by feature:

#### Core User Flow Components

1. **Home Component** (`/home`)
   - Entry point with interactive Leaflet map
   - Displays existing items as map markers
   - Provides access to scanner and showcases

2. **Scanner Component** (`/scanner`)
   - Camera access and real-time video streaming
   - Document detection using jscanify and OpenCV
   - Corner detection and perspective correction
   - Image capture with automatic cropping
   - Serves as: `projects/app/src/app/scanner/scanner.component.ts`

3. **Confirm Component** (`/confirm`)
   - Preview captured/scanned image
   - Allow user to retake or proceed
   - Navigate to discussion or property collection

4. **Discuss Component** (`/discuss`)
   - AI-powered chat interface
   - Streaming conversation with backend
   - Markdown rendering for AI responses
   - Message history display
   - Location selection via map integration

5. **Collect Properties Component** (`/collect-properties`)
   - Form-based property collection
   - Custom field support based on workspace configuration
   - Image attachment handling

#### Showcase Components

6. **Showcase Output Map** (`/showcase/output-map`)
   - Public-facing map visualization
   - Display all items from a workspace
   - Interactive markers with popups

7. **PPS25 Showcase** (`/showcase/pps25`)
   - Custom showcase for specific event/campaign

8. **JMA25 Showcase** (`/showcase/jma25`)
   - Custom showcase for specific event/campaign

9. **Showcase WS** (`/showcase-ws`)
   - 3D immersive visualization using Three.js
   - Layout strategies, one per button in the bottom layout toggle (hash key in parentheses):
     - **Map** (`svg`) – interactive placement on a custom SVG background with hotspots (`SvgBackgroundLayoutStrategy`)
     - **Thematic** (`tsne`) – hex-grid layout computed client-side from the taxonomy tree (`TaxonomyLayoutStrategy`)
     - **TSNE** (`tsne-grid`) – the embedding precalculated server-side (`TsneLayoutStrategy`)
     - **Clusters** (`circle-packing`) – clustered circular arrangement by group (`CirclePackingLayoutStrategy`)
   - **Thematic layout** (`TaxonomyLayoutStrategy`):
     - Taxonomy overlay labels: only sub-theme labels are shown; positions are derived from taxonomy label nodes, with TSNE cluster regions as fallback when topic metadata is unavailable
     - Labels update position in real-time at 60 fps using `ThreeRendererService.addFrameCallback()`
     - Fallback mapping: items missing from the taxonomy grid are still positioned, using a deterministic topic/theme centroid fallback (instead of being hidden)
     - Collision handling: all items (including uncertain/non-evaluated) are assigned globally unique hexbins; collisions are resolved by nearest-free-bin deterministic hex-spiral allocation, and sub-theme label anchor bins are kept free so labels do not share a bin with a photo node
   - **TSNE layout** (`TsneLayoutStrategy`) – a vector reproduction of the raster tiles rendered by the Leaflet `/show` output map, from the same source data:
     - Reads `tiles/<workspace>/config.json` for the current `set_id` and `state_hash`, then `tiles/<workspace>/<set_id>/config.json` for the grid, and refreshes whenever `state_hash` changes
     - Grid positions are used verbatim: the half-cell stagger of odd rows is already baked into the published `pos[0]` values, so no extra hex offset is applied
     - Items absent from the precalculated grid (added since the last recalculation) are hidden rather than approximated, so the view stays faithful to the tiles
     - Only positions come from the grid. Per-item tilt is derived from the item's current plausibility/favorable_future, exactly as in every other layout, so it reflects the latest evaluation rather than the `metadata.rotate` frozen into the set (which may lag behind)
     - Cluster titles are overlaid by `TsneClustersOverlayComponent`, matching the output map: italic with a cream halo, tilted by `-average_rotation × 2`, coloured prefer-dark or prevent-dark by the sign of `average_rotation`, and sized to span the cluster so they scale with zoom
     - Titles are localized with `TaxonomyService.localizeName()`, which follows the browser language (not the `lang` URL parameter)
   - Rejected items are excluded from showcase ingestion (`_private_moderation === 0` or `status === rejected`) and are not rendered in showcase-ws or output-map loops
   - User camera controls:
     - Pan: Click and drag to move around the canvas
     - Zoom: Mouse wheel to zoom in/out (centered on cursor)
     - Keyboard: Arrow keys to pan, +/- to zoom, R to reset view
     - Touch: Pinch-to-zoom and two-finger pan on mobile
   - Auto-fit mode: Automatically frames all photos in view
   - Smooth camera animations with damping
   - QR code for easy mobile access
   - **Clicking an item** works the same for every viewer, admin or not: the camera zooms into it, then the assumptions prompt appears. There is no other click action; evaluations are not edited from the showcase
   - **Assumptions prompt** (`AssumptionsPromptComponent`) – a notification in the bottom-right corner (above the layout toggle on phones) that asks "What do you see? What makes this possible?". Its "Record your assumptions" button opens the assumptions form in the sidebar (a bottom drawer on phones)
     - Shown only after a click's zoom lands; a background click during the zoom cancels it. Permalink zooms show nothing
     - Dismissed by its close button, `Escape`, a background click or entering demo mode. Clicking another item replaces it
   - **Assumptions sidebar** (`AssumptionsSidebarComponent`) – the showcase's only sidebar: on the right, 500px wide, or on phones (≤768px) a drawer along the bottom, 60% of the screen tall. It embeds the Tally assumptions form (`https://tally.so/embed/0V8BRZ`), passing `workspace_id`, `item_id` and `screenshot_url` as query parameters, which Tally reads into hidden fields (`screenshot_url` is left out for items without a screenshot). The URL is built by `assumptionsFormEmbedUrl()` in `showcase-ws/assumptions-form.ts`
     - Non-modal and without a backdrop, so the screenshot stays visible beside or above it. On desktop the zoom controls and layout toggle move clear of the panel; on phones the drawer covers the toggle
     - **The view is held on the item** while the form is open (`ThreeRendererService.lockFocusOnItem()` / `unlockFocus()`):
       - The camera frames the item so it fills 75% of the free part of the screen in its tighter dimension, centred there. The free part is the screen minus the panel, and on phones minus 56px at the top for the title and controls. `ShowcaseWsComponent.assumptionsPanelInsets()` supplies those insets, and they are read again on every zoom and resize, so a resize reframes the item
       - Panning is off: mouse or touch drag, two-finger pan and arrow keys do nothing, and items cannot be dragged
       - Zooming in still works (wheel, pinch, double-click, `+`/`-`, the zoom buttons), always around the item's centre rather than the pointer. Zooming out stops at the framing, and the reset-view button and `R` return to it
       - Fisheye is off, and the map shows no hover cursor
       - While locked, new scene bounds never refit the camera, and the camera is not clamped to the map's bounds
       - Clicks on the map, on the background or on other items, do nothing, so a stray tap cannot close the form
       - Unlocking leaves the camera where it is
     - While it is open its item is also the focused item, drawn sharp on the overlay canvas, and the rest of the map fades to 35% opacity, without blur (`ThreeRendererService.setFocusPhotoId()` and `setFocusDimming('subtle')`, the same mechanism as demo mode's, with a lighter dim). The map background (the strings) stays sharp, and the fade eases in and out over 0.3s with the sidebar
     - Focus moves to its close button when it opens. Its close button or `Escape` returns to the prompt (and focuses it). Entering demo mode or switching layouts closes both
     - `Escape` only reaches the showcase while focus is outside the form, since keys typed in the cross-origin Tally frame stay there
   - **Demo mode** (`DemoModeService`) – an unattended camera tour of the canvas, for wall displays. Items never move; the camera goes to them:
     1. One eased flight to the item where it already sits. The camera stays level: the item keeps its tilt on screen, so its string and labels read along the cone's own angles (`DEMO_ROLL_TO_ITEM` turns the roll back on). The framing (`ThreeRendererService.computeFocusFrame()`) fits the item's tilted footprint *plus* headroom above its top edge for the decoration (`DEMO_DECORATION_HEADROOM`) to ~62% of the viewport in whichever dimension is tighter, and centres that composition – so the labels never leave the viewport, portrait screens and steep tilts included
     2. Claim its high-res texture as the flight starts (`ThreeRendererService.setHighResPriorityId()`, tracked separately from the permalink target), so the swap lands before the camera arrives
     3. The item is drawn on the overlay canvas, in front of everything, from the moment the flight starts, but the map stays fully visible during the flight. Only on arrival is the main canvas blurred (20px) and faded to 10% (`ThreeRendererService.setFocusDimming('strong')`), and `DemoFocusOverlayComponent` hangs the item from its string with prefer/prevent clip(s) and its favorability and plausibility labels (human evaluation, falling back to the AI's). The labels have no background: the preference is bold and uppercase in the string's colour, an "-ish" suffix stays lowercase in the other side's colour, and the plausibility sits tight beneath it, just above the string. The string wipes in first, then the clips drop in on top of it together with the labels
     4. Dwell, then let the highlight go and fit the whole canvas back into view
     - Items are placed on the canvas as soon as the layout gives them a position; the tour never holds one back. Arrivals (via `photoAdded$`) are queued and toured ahead of the random picks
     - An item that is not on the canvas at that moment (filtered out, hidden, not yet `POSITIONED`) is moved to the back of the queue and toured if and when it appears; one that no longer exists is dropped
     - Every phase re-reads the item's position and re-checks the run id, so a repositioned, deleted or exited item unwinds the cycle cleanly
     - While the tour runs the UI controls are unmounted (the QR code, workspace title and cluster labels stay), the cursor is hidden and `ThreeRendererService.setUserControlEnabled(false)` takes pan/zoom/keys away from the viewer. `Escape`, or a tap/click anywhere on the full-viewport exit layer, ends the tour; pointer input is ignored for the first 500ms so the starting gesture cannot immediately end it
     - Entered from the admin toolbar toggle, or on its own with `?loop=true` (no admin key needed) once the canvas has settled
     - `?loop` is kept in step with the tour either way — added when it starts, removed when it ends — so the address bar always describes what is on screen and can be copied straight to a wall display. Written with `history.replaceState`, so toggling adds no history entries and the hash (view, item, search) is untouched
     - Timings and framing ratios live in `ANIMATION_CONSTANTS` (`DEMO_*`)
   - **Camera roll** – `ThreeRendererService` rolls the camera about the view axis (`animateCameraRoll()`), applied through `camera.up` before the per-frame `lookAt`. The screen↔world helpers (`projectScreenToWorld`, `panCamera`, `zoomAtPoint`, drag hit-testing) assume an unrolled camera, which holds because demo mode disables user control before rolling and unrolls before handing control back
   - Camera animations are generation-guarded: starting a new pan/zoom (or roll) supersedes the one in flight and resolves its promise, instead of two tweens fighting over the camera when a cycle is interrupted
    - **URL state**: the active view, focused item and search text live in the URL *hash*, and are kept in sync as the user navigates
       - Example: `/showcase-ws?workspace=XXX&api_key=YYY#view=tsne-grid&item=ZZZ&search=foo`
       - `view` (or its alias `layout`) accepts the exact strategy keys: `svg`, `tsne`, `tsne-grid`, `circle-packing`
       - `item` focuses an item – the camera zooms and centres on it
    - **URL query parameters**: `loop=true` (also `loop=1`) starts demo mode automatically once the canvas has settled – for unattended wall displays. Distinct from the global `demo` parameter read by `ApiService`, which only affects the scanner
       - Legacy forms are still accepted: a bare `#<view>` or a bare `#<item-id>`
   - **Access control**: Drag-to-edit only for users with admin_key
     - Visitors can view and click but not drag items
     - Editors with admin_key can drag and edit all items
          - SVG layout strategy:
             - Uses a per-hotspot deterministic slot grid (hex-like staggered) clipped to each `#hit > path`.
             - Slot order is a seeded shuffle for even coverage across the shape.
             - Placement selects the first slot that does not overlap other photos; otherwise applies a minimal nudge constrained to the path to resolve overlaps.
             - Path inclusion prefers `SVGGeometryElement.isPointInFill` when available; falls back to hotspot bounding box.
             - Excludes positions that would overlap header UI regions.
             - Slots are cached per hotspot to improve performance.

10. **Showcase WS Strategic** (`/showcase-ws-strategic`)
    - Facilitator view for strategic workshops using the Future Screenshots methodology
    - **URL parameters**: `workspace`, `api_key`, `sticky_svg` (optional SVG background for notes)
    - **Grid view**: Organizes screenshots in a table: groups (rows) × participants × rounds (columns)
      - Shows round prompts as column headers
      - Drag & drop screenshots to reposition within each cell
      - Reset-to-default button per screenshot
      - Copy participant link button per group
    - **Comment system**: Miro-style sticky note comments on each screenshot
      - Color picker (5 colors) for categorizing comments
      - Comments stored as `ws_comments` array on each item
    - **Sticky Notes view**: Displays all comments as draggable sticky notes
      - Optional SVG semantic template background (via `sticky_svg` URL param)
      - Notes can be dragged to positions on the SVG; positions are persisted
      - Notes show comment text and participant name
    - **Access**: Uses admin API key for read/write access to all items

#### Admin Components

10. **Admin Login** (`/admin/login`)
    - Google sign-in (Firebase Auth popup, always showing Google's account chooser)
    - Explains an automatic sign-out when the account isn't an admin (see [Authentication Flow](#authentication-flow))

11. **Admin Dashboard** (`/admin`)
    - Lists all workspaces with filtering, search and ordering
    - Top bar shows the signed-in email and a **Log out** button
    - Per-workspace links to moderation, ingest flows and the map
    - **NOW badge**: marks one workspace as the `/#now` quick-link target and optionally sets an end time (see [`/#now` Quick Link](#now-quick-link))

12. **Moderate Component** (`/admin/moderate`)
    - Content moderation interface
    - Approve/reject items
    - Edit item properties
    - Display and filter by auto-assigned taxonomy topics

13. **Workspace Form** (`/admin/workspace-form`)
    - Workspace creation and configuration
    - API key management
    - Custom field definitions
    - Workspace state (public, accepting submissions, interactive/strategic workshop) and the default `/#now` ingest mode (`metadata.now_default_mode`)

#### Supporting Components

14. **Password Prompt** (`/password-prompt`)
    - Password protection for workspaces
    - Session-based access control

15. **About Component** (`/about`)
    - Information about the platform

15. **Messages Component** (`/messages`)
    - Reusable chat message display
    - Markdown rendering
    - Streaming message support

### Services Architecture

#### Core Services

**ApiService** (`projects/app/src/app/api.service.ts`)
- Primary interface to backend APIs
- Workspace CRUD operations
- Item creation and management
- Screenshot upload and processing
- Conversation streaming
- Uses Angular HttpClient

**StateService** (`projects/app/src/app/state.service.ts`)
- Global application state using Angular Signals
- Manages:
  - Captured images
  - User authentication state
  - UI state (menu visibility, etc.)
  - Session data
- Provides reactive state updates across components

**AuthService** (`projects/app/src/app/auth.service.ts`)
- Firebase Authentication integration; the session persists in the browser (Firebase's IndexedDB persistence)
- Exposes the user (`user`), the Firebase ID token (`token` signal, `token$` once it exists) and the signed-in `email`
- `logout(reason?)` signs out and returns to `/admin/login`; `logoutReason` tells the sign-in page why when the sign-out was automatic

**PlatformService** (`projects/app/src/app/platform.service.ts`)
- Browser vs SSR detection
- Platform-specific logic routing
- Ensures proper server-side rendering

#### Specialized Services

**LeafletService** (`projects/app/src/app/home/leaflet.service.ts`)
- Leaflet map initialization and management
- Marker creation and clustering
- Map event handling
- Location selection interface

**ThreeRendererService** (`projects/app/src/app/showcase-ws/three-renderer.service.ts`)
- Three.js scene management
- Camera controls with zoom and pan
  - Mouse wheel zoom (centered on cursor)
  - Click-and-drag panning
  - Keyboard navigation (arrows, +/-, R for reset)
  - Touch support for mobile devices
  - Auto-fit mode with manual override
- 3D visualization rendering
- Animation loop management
- Photo mesh creation and texture management

**ShowcaseApiService** (`projects/app/src/app/showcase/showcase-api.service.ts`)
- Public API for showcase data
- Read-only access to workspace items
- No authentication required

**AdminApiService** (`projects/app/src/admin-api.service.ts`)
- Admin-specific operations
- `listWorkspaces()` (`GET /`) is the admin screens' root call; a 401 from it signs the user out (see [Authentication Flow](#authentication-flow))
- Moderation actions
- Workspace management
- Writes to the server's global key-value store (`setGlobalKey()`, `setNowTarget()`) using the admin's Firebase token

**NowTargetService** (`projects/app/src/app/shared/now-target.service.ts`)
- Read side of the `/#now` quick-link target: fetches `GET /global/now` (public) and exposes it as a `target` signal
- Shared parsing/validation (`parseNowTarget`), expiry check (`isNowTargetExpired`) and ingest URL builder (`buildNowIngestUrl`)

**TaxonomyService** (`projects/app/src/app/shared/taxonomy.service.ts`)
- Fetches and caches the cross-workspace taxonomy from `GET /taxonomy`
- Resolves topic IDs (e.g. `"climate-disaster/rising-sea-levels"`) to localized display names
- Provides theme options for the topic filter in admin views

## Data Flow

### User Submission Flow

```
1. User opens app → Home Component
   ↓
2. Clicks "Scan" → Scanner Component
   ├─ Camera access granted
   ├─ Real-time document detection (jscanify/OpenCV)
   ├─ User captures image
   └─ Automatic perspective correction
   ↓
3. Confirm Component
   ├─ Preview processed image
   └─ User approves or retakes
   ↓
4. Discuss Component
   ├─ StateService stores image in memory
   ├─ User chats with AI about their vision
   ├─ ApiService streams conversation to backend
   ├─ Backend processes with AI (Python Cloud Function)
   ├─ Markdown responses rendered in real-time
   └─ User selects location on map (LeafletService)
   ↓
5. Backend Processing
   ├─ Image uploaded to storage
   ├─ Item created in Firestore
   ├─ Metadata extracted and stored
   └─ Geolocation associated
   ↓
6. Confirmation
   └─ Item visible on map (Home Component)
```

### Authentication Flow

```
Workshop Mode (Public):
User → Password Prompt → Session Storage → Access Granted

Admin Mode:
User → Admin Login → Firebase Auth → AuthService → Admin Interface
```

#### Admin sign-in and the root call

1. `/admin/login` signs in with Google (Firebase Auth). Any Google account can sign in to Firebase; being an admin is decided by the API server.
2. `AuthGuard` lets any signed-in user into `/admin`, `/admin/all`, `/admin/new` and `/admin/edit/:id`.
3. The dashboard (`/admin`) and `/admin/all` start with the **root call**, `GET /` (`AdminApiService.listWorkspaces()`), sent as `Authorization: Bearer <Firebase ID token>`. They wait for the ID token (`AuthService.token$`) first, because `getIdToken()` is async and a request without it would be rejected.
4. The server accepts the token only if its email is in the database's admin list (`config/config.admins`); otherwise it answers **401**.
5. On a 401 from the root call, `listWorkspaces()` calls `AuthService.logout('unauthorized')`: Firebase signs out and the user lands on `/admin/login`, which says the account has no admin access. The Google popup shows the account chooser, so they can pick another account. This is deliberately limited to `GET /`; a 401 from any other request does not sign the user out.
6. Admins sign out themselves with the **Log out** button in the dashboard's top bar.

### Showcase Data Flow

```
Public User → Showcase Component
   ↓
ShowcaseApiService → Backend API (unauthenticated)
   ↓
Firestore (read-only query)
   ↓
Items returned → Visualization
   ├─ 2D Map (Leaflet)
   └─ 3D Scene (Three.js)
```

#### Showcase Live Updates

The 3D showcase (`showcase-ws`) keeps itself current by polling:

- **Items**: every 30 seconds (`API_POLLING_INTERVAL`) it fetches items updated since the newest timestamp it has seen. New items are placed on the canvas (and toured next by demo mode); changed evaluations and drag positions are synced onto existing items; rejected items are removed.
- **TSNE layout**: on every poll the `TsneLayoutStrategy` re-reads `tiles/<workspace>/config.json`. When its `state_hash` changed (the server writes a new `set_id` after each clustering run), the new set is loaded and the layout re-run, so items missing from the previous set appear and the rest glide to their new positions.
- **Winding down**: polling stops once the workspace is quiet, meaning no item was created or updated in the last 30 minutes (`ITEM_STALE_TIMEOUT`), unless the workspace is the current `/#now` target, which keeps polling for as long as it stays the target (it may be waiting for its first submissions). A quiet workspace re-checks the `/#now` target every 5 minutes (`NOW_RECHECK_INTERVAL`), so a display left on a former NOW workspace winds down after the badge moves on. Once stopped, polling does not restart without a reload.

### Showcase Camera Controls

The Showcase WS component provides interactive camera controls for navigating the 3D visualization:

**Camera Modes:**
- **Auto-fit Mode**: Camera automatically positions to show all photos (default behavior)
- **Manual Mode**: User controls camera with zoom and pan (activated on first interaction)

**Input Methods:**

*Mouse Controls:*
- **Pan**: Click and drag on empty space (not on photos)
- **Zoom**: Mouse wheel scroll (zoom centered on cursor position)
- **Photo Drag**: Click and drag photos (only in SVG layout mode)

*Keyboard Controls:*
- **Arrow Keys**: Pan camera in respective direction
- **+ / =**: Zoom in (centered on viewport)
- **- / _**: Zoom out (centered on viewport)
- **R**: Reset view to auto-fit mode

*Touch Controls (Mobile):*
- **Pan**: Two-finger drag
- **Zoom**: Pinch gesture (to be enhanced)
- **Photo Drag**: Single finger drag on photos (SVG layout only)

**Technical Implementation:**
- Camera position smoothly interpolates to target using damping (easing)
- Zoom is constrained between minCamZ (300) and maxCamZ (50,000) units
- Pan converts pixel deltas to world space coordinates
- Cursor-centered zoom maintains the point under cursor during zoom
- Separate event handling for photo dragging vs canvas panning
- Reset button in UI returns to auto-fit mode with smooth animation

## API Protocols and Interfaces

### Backend API Endpoints

Base URL: Configured via environment/workspace settings

#### Access Control

The showcase supports four levels of access:

1. **Visitors** (no admin_key, no item_key)
   - Can view items in the showcase
   - Can click items to trigger focus animation, followed by the assumptions prompt
   - Cannot drag items or edit evaluations
   - When `drag_all` mode is active, can drag any item to the SVG map

2. **Editors** (with admin_key) 
   - Can drag all items in interactive layouts (SVG) at any time
   - Click items like visitors do (zoom, then the assumptions prompt); evaluations are edited outside the showcase
   - Full editing permissions for all items
   - Can enable/disable/adjust the `drag_all` countdown timer

3. **Authors** (with `?key=<item_key>` URL parameter)
   - Can drag all items belonging to the same author_id
   - Positions are saved to the API using the item_key for authentication
   - Author identity is resolved by matching the item_key against loaded items

#### drag_all Mode

The `drag_all` mode is a temporary workshop feature that allows any participant (even unauthenticated) to drag screenshots onto the SVG map:

- **Activated by** an admin from the showcase UI (button in the controls panel)
- **Duration**: 15 minutes by default; the admin can add/subtract minutes or stop early
- **Expiry**: Stored as `drag_all_until` (ISO timestamp) in the workspace metadata
- **Cross-client sync**: All clients poll workspace metadata every 30 seconds and pick up the flag
- **Countdown banner**: Shown to all viewers while active; admin controls are embedded
- **Position saves**: Positions are persisted using the best available credential:
  1. Admin key (if present)
  2. API key / collaborate key (if present in URL)
  3. Photo's own item_key (for authors)
  4. Graceful silent failure (visual drag only, no server persistence)

#### `/#now` Quick Link

`/#now` (alias `/#new`) is a stable, shareable link that always leads to the ingest flow of whichever workspace is currently "live". It must work for any visitor on any device, so the target is stored **server-side** in the per-database global key-value store rather than in workspace metadata or browser storage:

- **Storage**: global key `now` (`GET /global/now` is public; `PUT /global/now` requires an admin Firebase token). Value:
  ```json
  { "workspace_id": "...", "api_key": "<collaborate key>", "mode": "evaluate|workshop|batch", "end_time": "<ISO datetime>|null" }
  ```
  A `null` value (or an unset key → 404) means no workspace is live.
- **Set by** an admin from the Admin Dashboard NOW badge. Activating a workspace also enables `collaborate` on it (the quick link leads to submission). The `mode` is copied from the workspace's `metadata.now_default_mode` and re-synced when that field is edited in the Workspace Form while the workspace is the target.
- **End time**: optional; set/cleared from the NOW badge. When passed, `/#now` stops redirecting (the key is left in place so the admin can extend or clear it). The main menu shows "NOW active until …" inside the target workspace while an end time is set.
- **Resolution** (`AppComponent`, browser only): on load and on `hashchange`, if the hash starts with `#now`/`#new`, fetch the target and `location.replace()` to `prescan?workspace=…&api_key=…` (+`&ws=true` for `workshop`, `&automatic=true` for `batch`), relative to the document base href. `#now?mode=<mode>` overrides the stored mode.

#### Workspace Management

**GET** `/api/workspace/{workspace_id}`
- Retrieve workspace configuration
- Query params: `api_key`, optional `password`
- Response: Workspace object with settings, fields, permissions

**POST** `/api/workspace`
- Create new workspace
- Requires admin authentication
- Body: Workspace configuration object

**PUT** `/api/workspace/{workspace_id}`
- Update workspace settings
- Requires admin API key
- Body: Updated workspace object

#### Item Management

**POST** `/api/item`
- Create new item
- Query params: `workspace`, `api_key`
- Body: Item data including image, properties, location
- Response: Created item with ID

**PUT** `/api/item/{item_id}`
- Update existing item
- Requires appropriate permissions
- Body: Updated item properties

**GET** `/api/items`
- List items for workspace
- Query params: `workspace`, optional filters
- Response: Array of item objects

#### AI Conversation

**POST** `/api/conversation/stream`
- Streaming AI conversation endpoint
- Uses Server-Sent Events (SSE)
- Query params: `workspace`, `api_key`
- Body: Conversation history, current message
- Response: Streamed markdown chunks

#### Screenshot Processing

**POST** `/api/screenshot`
- Upload and process scanned image
- Multipart form data
- Query params: `workspace`, `api_key`
- Response: Processed image URL and metadata

### Data Models

#### Workspace Object

```typescript
interface Workspace {
  id: string;
  name: string;
  description: string;
  password?: string;
  api_keys: {
    collaborator: string;
    admin: string;
  };
  custom_fields?: Array<{
    name: string;
    type: 'text' | 'number' | 'select';
    required: boolean;
    options?: string[];
  }>;
  settings: {
    allow_public_submission: boolean;
    require_location: boolean;
    enable_ai_chat: boolean;
  };
}
```

#### Item Object

```typescript
interface Item {
  id: string;
  workspace_id: string;
  image_url: string;
  thumbnail_url?: string;
  location: {
    lat: number;
    lng: number;
  };
  properties: Record<string, any>;
  conversation?: Array<{
    role: 'user' | 'assistant';
    content: string;
    timestamp: number;
  }>;
  created_at: number;
  updated_at: number;
  status: 'pending' | 'approved' | 'rejected';
}
```

## State Management

The application uses Angular Signals for reactive state management:

### Global State (StateService)

```typescript
// Current images in processing
images: WritableSignal<string[]>

// Menu visibility
menuOpened: WritableSignal<boolean>

// Authentication state
authState: Signal<AuthState>

// Workspace configuration
workspace: Signal<Workspace | null>
```

### Component-Level State

Components use local signals for UI state:
- Form inputs
- Loading states
- Error messages
- Derived computed values

## Internationalization

The platform supports three languages using Angular i18n:

- **English (en)** - Default locale
- **Hebrew (he)** - RTL support
- **Dutch (nl)** - Nederlands

Translation files located in: `projects/app/src/locale/`

Build process generates separate locale-specific bundles.

## Deployment Architecture

### Build Process

1. Angular production build with AOT compilation
2. Separate builds for each locale (en, he, nl)
3. SSR compilation for server-side rendering
4. Asset optimization and bundling

### Hosting

- **Primary:** GitHub Pages
- **Distribution:** Automated via GitHub Actions
- **Deployment Script:** `deploy.sh`
- **Branch:** `gh-pages` (automatically managed)

### Continuous Integration

```
Push to main branch
   ↓
GitHub Actions trigger
   ↓
Node.js 20 environment setup
   ↓
npm install
   ↓
deploy.sh execution
   ├─ Build all locales
   ├─ Create distribution branch
   └─ Push to gh-pages
   ↓
GitHub Pages deployment
```

## Security Considerations

### Authentication Layers

1. **Public Access:** Password-protected workspaces
2. **Collaborator Access:** API key required for submissions
3. **Admin Access:** Firebase Authentication (the account's email must be on the database's admin list) + admin API key

### API Security

- API keys transmitted via query parameters (HTTPS required)
- CORS configuration on backend
- Rate limiting on Cloud Functions
- Input validation on all endpoints

### Client-Side Security

- XSS prevention via Angular's built-in sanitization
- Content Security Policy headers
- HTTPS-only communication
- Secure session storage for passwords

## Performance Optimizations

### Frontend

- Lazy loading of feature routes
- OnPush change detection strategy
- Image compression before upload
- Efficient signal-based reactivity
- Tree-shakeable standalone components

### Backend

- Firestore indexes for efficient queries
- Cached workspace configurations
- Optimized Cloud Function cold starts
- CDN for static assets

### Build

- Bundle size budgets (1.5MB warning, 2MB error)
- Tree shaking and dead code elimination
- Differential loading for modern browsers
- Prerendering for SSR routes

## Error Handling and Monitoring

### Client-Side

- Sentry integration configured (projects/app/src/app/app.config.ts)
- Global error handling
- User-friendly error messages
- Graceful degradation for offline scenarios

### Backend

- Cloud Functions error logging
- Firebase monitoring
- API error responses with appropriate HTTP status codes

## Related Repositories

- **Frontend:** https://github.com/whiletrue-industries/future-screenshots
- **Backend:** https://github.com/whiletrue-industries/chronomaps-server (Firebase/Python)
- **Project Management:** https://github.com/orgs/whiletrue-industries/projects/4/views/2
