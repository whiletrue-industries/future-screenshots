import * as THREE from 'three';
import { Injectable, inject } from '@angular/core';
import { signal, Signal } from '@angular/core';
import { fromEvent, Subject, takeUntil } from 'rxjs';
import { PhotoData, PhotoAnimationState } from './photo-data';
import { PHOTO_CONSTANTS } from './photo-constants';
import { ANIMATION_CONSTANTS } from './animation-constants';
import { FisheyeEffectService } from './fisheye-effect.service';
import { PlatformService } from '../../platform.service';

/**
 * How far the rest of the map recedes behind the focused item: not at all,
 * a light fade (the assumptions form) or a blur and deep fade (the demo tour).
 */
export type FocusDimming = 'off' | 'subtle' | 'strong';

/** Pixels of the screen a panel covers, on each side. */
export interface ScreenInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ThreeRendererOptions {
  photoWidth?: number;   // default PHOTO_CONSTANTS.PHOTO_WIDTH
  photoHeight?: number;  // default PHOTO_CONSTANTS.PHOTO_HEIGHT
  fovDeg?: number;       // default 45
  cameraMargin?: number; // world units, default 300
  cameraDamp?: number;   // default 6
  anisotropy?: number;   // default 4
  background?: number;   // default 0x0b0e13
  svgBackground?: {
    enabled: boolean;
    svgElement?: SVGSVGElement;
    scale?: number;
    offsetX?: number;
    offsetY?: number;
    radius?: number;
  };
}

export interface SceneBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

type TweenFn = (dt: number) => boolean;

@Injectable({
  providedIn: 'root'
})
export class ThreeRendererService {
  // Configuration
  private readonly PHOTO_W: number;
  private readonly PHOTO_H: number;
  private readonly FOV_DEG: number;
  private readonly CAM_MARGIN: number;
  private readonly DEFAULT_COMPOSITION_MARGIN_RATIO = 0.1;
  private readonly MAX_COMPOSITION_MARGIN_RATIO = 0.3;
  private readonly CAM_DAMP: number;
  private readonly ANISO: number;
  private readonly BG: number;
  private readonly FISHEYE_SCALE_DAMPING = 5; // Lower = slower/smoother animation
  private readonly FISHEYE_RENDER_ORDER_BASE = 1_000_000; // Keep fisheye items above normal layers

  // SVG rendering resolution constants
  private static readonly SVG_TARGET_RESOLUTION = 4000;
  private static readonly SVG_HOVER_OVERLAY_RESOLUTION = 1024;

  // Three.js objects
  private container: HTMLElement | null = null;
  private renderer!: THREE.WebGLRenderer;
  private overlayRenderer: THREE.WebGLRenderer | null = null;

  /** Blur and fade of the main canvas – everything but the focused item – for each dimming level. */
  private static readonly FOCUS_DIMMING: Record<Exclude<FocusDimming, 'off'>, { blurPx: number; opacity: number; seconds: number }> = {
    subtle: { blurPx: 0, opacity: 0.35, seconds: ANIMATION_CONSTANTS.FOCUS_SUBTLE_DIM_TRANSITION_DURATION },
    strong: { blurPx: 20, opacity: 0.1, seconds: ANIMATION_CONSTANTS.DEMO_DIM_TRANSITION_DURATION },
  };
  /** Draw order that keeps the focused item in front if the overlay canvas cannot be created. */
  private static readonly FOCUS_RENDER_ORDER = 1000;

  /**
   * Item drawn sharp, on its own canvas, in front of everything else: the
   * demo tour's current item, or the item whose assumptions form is open.
   */
  private focusPhotoId: string | null = null;

  /**
   * The view held on one item (the one whose assumptions form is open): no
   * panning, and zoom only in, around the item, never out past the framing
   * that fits it into the part of the screen the insets leave free. The insets
   * are read on demand, so a resize reframes against the panel's new size.
   */
  private focusLock: { photoId: string; insets: () => ScreenInsets } | null = null;
  /** Share of the free area, in its tighter dimension, the locked item fills. */
  private static readonly FOCUS_LOCK_FILL = 0.75;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private root!: THREE.Group;
  private clock!: THREE.Clock;
  private texLoader!: THREE.TextureLoader;

  // State management
  private rafRunning = false;
  private activeTweens: TweenFn[] = [];
  private contentBounds: SceneBounds = { minX: +Infinity, maxX: -Infinity, minY: +Infinity, maxY: -Infinity };
  private bounds: SceneBounds = { minX: +Infinity, maxX: -Infinity, minY: +Infinity, maxY: -Infinity };
  private targetCamZ = 1200;
  private zSpawn = 700;
  private isInitialized = false;
  private destroy$ = new Subject<void>();

  // Texture cache
  private textureCache = new Map<string, THREE.Texture>();
  private loadingTextures = new Map<string, Promise<THREE.Texture>>();
  private highResTextureCache = new Map<string, THREE.Texture>();
  private loadingHighResTextures = new Map<string, Promise<THREE.Texture>>();
  private maxTextureSize = 4096; // WebGL max texture size (will be queried from context)

  // SVG Background
  private svgBackgroundPlane?: THREE.Mesh;
  private svgBackgroundTexture?: THREE.Texture;
  private svgBackgroundOptions?: { enabled: boolean; svgElement?: SVGSVGElement; scale?: number; offsetX?: number; offsetY?: number; radius?: number; desiredOpacity?: number; };

  // Drag and Drop
  private raycaster = new THREE.Raycaster();
  private mouse = new THREE.Vector2();
  private hasUserInteracted = false; // Track if user has moved mouse/touched screen
  private isDragging = false;
  private draggedMesh: THREE.Mesh | null = null;
  private dragPlane = new THREE.Plane();
  private dragOffset = new THREE.Vector3();
  private dragCallbacks = new Map<THREE.Mesh, (position: { x: number; y: number; z: number }) => void>();
  private hoverOnlyMeshes = new Set<THREE.Mesh>();  // Meshes that should only have hover detection, not dragging
  private meshToPhotoId = new Map<THREE.Mesh, string>();
  private photoIdToMesh = new Map<string, THREE.Mesh>(); // Reverse map from photoId to mesh
  private meshToPhotoData = new Map<THREE.Mesh, any>(); // Store PhotoData for drag callbacks
  private currentLayoutStrategy: any = null; // Store reference to current layout strategy
  private layoutStrategyRef: any = null; // Store reference for debug visualization
  
  // Touch gesture tracking
  private lastTouchDistance = 0;
  private touchStartDistance = 0;
  private touchPanStart = { x: 0, y: 0 };
  private isTwoFingerGesture = false;
  
  // SVG Container for hotspot detection
  private svgContainer: HTMLElement | null = null;
  private svgHoverOverlayElement: SVGSVGElement | null = null;
  private svgHoverOverlayGroups = new Map<string, SVGElement>();
  private svgHoverOverlayCanvas: HTMLCanvasElement | null = null;
  private svgHoverOverlayContext: CanvasRenderingContext2D | null = null;
  private svgHoverOverlayTexture?: THREE.CanvasTexture;
  private svgHoverOverlayPlane?: THREE.Mesh;
  private activeHoverGroupId: string | null = null;
  private hoverOverlayRenderToken = 0;
  private svgHoverOverlayCachedImages = new Map<string | null, ImageData>();
  private svgHoverOverlayPendingImage: HTMLImageElement | null = null;
  
  // Unified drag-complete callback (position + hotspot data in one call)
  private onDragCompleteCallback?: (photoId: string, result: {
    position: { x: number; y: number; z: number };
    isOutOfBounds: boolean;
    hotspotData: { [key: string]: string | number } | null;
  }) => Promise<void>;

  // Click callbacks
  private onPhotoClickCallback?: (photoId: string) => void;
  private onBackgroundClickCallback?: () => void;
  private mouseDownPosition = new THREE.Vector2();
  private clickThreshold = 5; // pixels - max movement to be considered a click
  private readonly FALLBACK_MOUSE_MOVEMENT = 1000; // Large fallback value when coordinates unavailable

  private hoveredMesh: THREE.Mesh | null = null;
  
  // Store fisheye state before dragging
  private wasFisheyeEnabled = false;

  // Camera Controls (Zoom & Pan)
  private userControlEnabled = true;
  private targetCamX = 0;
  private targetCamY = 0;
  private computedMinCamZ = 300;
  private computedMaxCamZ = 50000;
  private isPanning = false;
  private panStartMouse = new THREE.Vector2();
  private panStartCameraPos = new THREE.Vector3();
  private cameraMode: 'auto-fit' | 'user-controlled' = 'auto-fit';
  /**
   * Camera roll around the view axis, in radians. Non-zero only while demo mode
   * aligns the view with a tilted item. The screen↔world helpers below
   * (projectScreenToWorld, panCamera, zoomAtPoint, drag hit-testing) assume an
   * unrolled camera, which holds because demo mode disables user control before
   * rolling and unrolls before handing control back.
   */
  private camRoll = 0;
  /**
   * Generation counters for camera animations. Starting a new pan/zoom (or a new
   * roll) supersedes the one in flight instead of the two fighting over the
   * camera — which is what an interrupted demo mode cycle would otherwise do.
   */
  private camMoveTweenId = 0;
  private camRollTweenId = 0;
  private lastMousePos = new THREE.Vector2();
  private lastClientX: number | null = null;
  private lastClientY: number | null = null;
  private meshToUrl = new Map<THREE.Mesh, string>();
  private meshToEnhancedUrl = new Map<THREE.Mesh, string>();
  private highResActive = new Set<THREE.Mesh>();
  private lodAccumTime = 0;

  // Fisheye Effect
  private fisheyeService: FisheyeEffectService;
  private fisheyeEnabled = false;
  private fisheyeEnabledSignal = false; // Track original request to re-enable on zoom change
  private fisheyeResumeOnPointer = false; // Re-enable fisheye after animation + first pointer move
  
  // Performance optimizations
  private frustum = new THREE.Frustum();
  private frustumMatrix = new THREE.Matrix4();
  private lastRenderTime = 0;
  private isSceneIdle = false;
  private idleCheckInterval = 0;
  private readonly IDLE_THRESHOLD = 0.001; // Camera movement threshold for idle detection
  private readonly IDLE_CHECK_INTERVAL = 0.1; // Check for idle state every 100ms
  private visibleMeshCount = 0;
  private totalMeshCount = 0;
  private cullingLogCounter = 0;
  
  // Performance monitoring
  private performanceMonitoring = false;
  private frameCount = 0;
  private lastFpsUpdate = 0;
  private currentFps = 0;
  private renderCount = 0;
  private skippedFrames = 0;
  private frameCallbacks = new Set<() => void>();
  private fisheyeAnimationLock = false;   // True while we intentionally keep fisheye off during an animation
  private fisheyeAffectedMeshes = new Set<THREE.Mesh>();
  private topFisheyeMesh: THREE.Mesh | null = null;
  private thematicFisheyeEffectsEnabled = false;
  private fisheyeLastDeltaTime = 1 / 60;
  private fisheyePointerActive = false;
  private taxonomyEffectBaseOpacity = new Map<THREE.Mesh, number>();
  private taxonomyHoverFocus: { topicId: string | null; themeId: string | null } | null = null;
  private fisheyeFocusPoint = new THREE.Vector3();
  private permalinkTargetId: string | null = null;
  private highResPriorityId: string | null = null;
  private meshOriginalStates = new Map<THREE.Mesh, { position: THREE.Vector3; scale: THREE.Vector3; renderOrder: number }>();
  
  // Hover state signal for cursor feedback
  private hoveredItemSignal = signal(false);

  // Filtered items are rendered semi-transparent and should be non-interactive.
  private readonly INTERACTIVE_OPACITY_THRESHOLD = 0.99;

  // Settings Panel Controls
  private rotationSpeedMultiplier = 1.0;
  private panSensitivityMultiplier = 1.0;
  private dofStrength = 0;
  private dofPass: any = null; // Post-processing pass for depth of field (if implemented)
  
  private platformService = inject(PlatformService);

  constructor() {
    this.fisheyeService = new FisheyeEffectService();
    const opts: ThreeRendererOptions = {};
    this.PHOTO_W = opts.photoWidth ?? PHOTO_CONSTANTS.PHOTO_WIDTH;
    this.PHOTO_H = opts.photoHeight ?? PHOTO_CONSTANTS.PHOTO_HEIGHT;
    this.FOV_DEG = opts.fovDeg ?? 45;
    this.CAM_MARGIN = opts.cameraMargin ?? 300;
    this.CAM_DAMP = opts.cameraDamp ?? 0.1 * 10000;
    // Reduce anisotropic filtering on mobile for better performance
    this.ANISO = opts.anisotropy ?? (this.platformService.isMobile ? 2 : 4);
    this.BG = opts.background ?? 0xFFFDF6;
  }

  // Public API
  async initialize(container: HTMLElement, options?: Partial<ThreeRendererOptions>): Promise<void> {
    if (this.isInitialized) {
      throw new Error('ThreeRendererService is already initialized');
    }

    this.container = container;
    
    // Apply any runtime options
    if (options) {
      if (options.svgBackground) {
        this.svgBackgroundOptions = options.svgBackground;
      }
    }

    await this.initializeThreeJS();
    this.isInitialized = true;
  }

  async createPhotoMesh(photoData: PhotoData): Promise<THREE.Mesh> {
    if (!this.isInitialized) {
      throw new Error('ThreeRendererService not initialized');
    }

    const texture = await this.loadTexture(photoData.url);
    const material = new THREE.MeshBasicMaterial({ 
      map: texture, 
      transparent: true, 
      opacity: 1.0 
    });
    const geometry = new THREE.PlaneGeometry(this.PHOTO_W, this.PHOTO_H);
    const mesh = new THREE.Mesh(geometry, material);

    // Set initial position
    const pos = photoData.currentPosition;
    mesh.position.set(pos.x, pos.y, pos.z);
    
    // Set renderOrder from metadata (preferred photos on top of prevent photos)
    const metadataRenderOrder = photoData.metadata['renderOrder'] as number | undefined;
    mesh.renderOrder = metadataRenderOrder !== undefined ? metadataRenderOrder : 0;
    
    // Apply rotation based on metadata
    const rotation = this.calculatePhotoRotation(photoData);
    mesh.rotation.z = rotation;
    
    this.root.add(mesh);
    photoData.setMesh(mesh);
    // Track PhotoData for hover/fisheye so positions stay current after layout changes
    this.meshToPhotoData.set(mesh, photoData);
    // Track URLs for LOD decisions (thumbnail for low-res, enhanced for high-res)
    this.meshToUrl.set(mesh, photoData.url);
    this.meshToEnhancedUrl.set(mesh, photoData.enhancedUrl);
    
    return mesh;
  }

  updatePhotoMesh(photoData: PhotoData): void {
    if (!photoData.mesh) return;

    const pos = photoData.currentPosition;
    photoData.mesh.position.set(pos.x, pos.y, pos.z);
    
    // Update renderOrder from metadata (preferred photos on top of prevent photos)
    const metadataRenderOrder = photoData.metadata['renderOrder'] as number | undefined;
    photoData.mesh.renderOrder = metadataRenderOrder !== undefined ? metadataRenderOrder : 0;
    
    // Update rotation based on current metadata
    const rotation = this.calculatePhotoRotation(photoData);
    photoData.mesh.rotation.z = rotation;
  }

  removePhotoMesh(photoData: PhotoData): void {
    if (!photoData.mesh) return;

    this.root.remove(photoData.mesh);
    
    // Dispose of geometry and material
    photoData.mesh.geometry.dispose();
    if (photoData.mesh.material instanceof THREE.Material) {
      photoData.mesh.material.dispose();
    }
    this.meshToPhotoData.delete(photoData.mesh);
    this.meshToUrl.delete(photoData.mesh);
    this.meshToEnhancedUrl.delete(photoData.mesh);
    const photoId = this.meshToPhotoId.get(photoData.mesh);
    if (photoId) {
      this.photoIdToMesh.delete(photoId);
    }
    this.meshToPhotoId.delete(photoData.mesh);
    this.dragCallbacks.delete(photoData.mesh);
    this.highResActive.delete(photoData.mesh);
    if (this.topFisheyeMesh === photoData.mesh) {
      this.topFisheyeMesh = null;
    }
    this.fisheyeAffectedMeshes.delete(photoData.mesh);
    this.taxonomyEffectBaseOpacity.delete(photoData.mesh);
    
    photoData.setMesh(null);
  }

  updateMeshPosition(mesh: THREE.Mesh, position: { x: number; y: number; z: number }): void {
    mesh.position.set(position.x, position.y, position.z);
  }

  /**
   * Upgrade mesh texture to high-resolution version for showcase
   */
  async upgradeToHighResTexture(mesh: THREE.Mesh, url: string): Promise<void> {
    try {
      const highResTexture = await this.loadHighResTexture(url);
      
      if (mesh.material instanceof THREE.MeshBasicMaterial) {
        // Dispose old texture if it was low-res (not high-res cached)
        const oldTexture = mesh.material.map;
        if (oldTexture && !this.highResTextureCache.has(url)) {
          oldTexture.dispose();
        }
        
        // Apply high-res texture
        mesh.material.map = highResTexture;
        mesh.material.needsUpdate = true;
        this.wakeUpRenderLoop();
      }
    } catch (error) {
      console.warn('Failed to upgrade to high-res texture, keeping low-res:', error);
      // Fallback: keep the existing low-res texture
    }
  }

  /**
   * Downgrade mesh texture back to low-resolution version
   */
  async downgradeToLowResTexture(mesh: THREE.Mesh, url: string): Promise<void> {
    try {
      // Ensure low-res texture is loaded
      const lowResTexture = await this.loadTexture(url);
      
      if (mesh.material instanceof THREE.MeshBasicMaterial) {
        // Apply low-res texture (high-res texture stays in cache)
        mesh.material.map = lowResTexture;
        mesh.material.needsUpdate = true;
        

      }
    } catch (error) {
      console.warn('Failed to downgrade to low-res texture:', error);
    }
  }

  removeMesh(mesh: THREE.Mesh): void {
    this.root.remove(mesh);
    this.meshToUrl.delete(mesh);
    this.highResActive.delete(mesh);
    
    // Clean up drag state for this mesh
    this.dragCallbacks.delete(mesh);
    this.hoverOnlyMeshes.delete(mesh);
    
    // Dispose of geometry and material
    mesh.geometry.dispose();
    if (mesh.material instanceof THREE.Material) {
      mesh.material.dispose();
    }
  }

  animateToPosition(
    mesh: THREE.Mesh, 
    fromPosition: { x: number; y: number; z: number },
    toPosition: { x: number; y: number; z: number },
    durationSec: number
  ): Promise<void> {
    return new Promise((resolve) => {
      const tweenFn = this.makeTween(durationSec, (progress: number) => {
        const ex = this.easeOutCubic(progress);
        const ez = this.easeInOutCubic(progress);
        
        const x = this.lerp(fromPosition.x, toPosition.x, ex);
        const y = this.lerp(fromPosition.y, toPosition.y, ex);
        const z = this.lerp(fromPosition.z, toPosition.z, ez);
        
        mesh.position.set(x, y, z);
        
        if (progress >= 1.0) {
          mesh.position.set(toPosition.x, toPosition.y, toPosition.z);
          resolve();
        }
      });
      
      this.addTween(tweenFn);
    });
  }

  animateOpacity(
    mesh: THREE.Mesh,
    fromOpacity: number,
    toOpacity: number,
    durationSec: number
  ): Promise<void> {
    return new Promise((resolve) => {
      // Ensure material supports transparency
      if (mesh.material && 'transparent' in mesh.material) {
        (mesh.material as any).transparent = true;
      }
      
      const tweenFn = this.makeTween(durationSec, (progress: number) => {
        const eased = this.easeOutCubic(progress);
        const opacity = this.lerp(fromOpacity, toOpacity, eased);
        
        if (mesh.material && 'opacity' in mesh.material) {
          (mesh.material as any).opacity = opacity;
        }
        
        if (progress >= 1.0) {
          if (mesh.material && 'opacity' in mesh.material) {
            (mesh.material as any).opacity = toOpacity;
          }
          resolve();
        }
      });
      
      this.addTween(tweenFn);
    });
  }

  animatePositionAndOpacity(
    mesh: THREE.Mesh,
    fromPosition: { x: number; y: number; z: number },
    toPosition: { x: number; y: number; z: number },
    fromOpacity: number,
    toOpacity: number,
    durationSec: number
  ): Promise<void> {
    return new Promise((resolve) => {
      // Ensure material supports transparency
      if (mesh.material && 'transparent' in mesh.material) {
        (mesh.material as any).transparent = true;
      }
      
      const tweenFn = this.makeTween(durationSec, (progress: number) => {
        const ex = this.easeOutCubic(progress);
        const ez = this.easeInOutCubic(progress);
        
        // Animate position
        const x = this.lerp(fromPosition.x, toPosition.x, ex);
        const y = this.lerp(fromPosition.y, toPosition.y, ex);
        const z = this.lerp(fromPosition.z, toPosition.z, ez);
        mesh.position.set(x, y, z);
        
        // Animate opacity
        const opacity = this.lerp(fromOpacity, toOpacity, ex);
        if (mesh.material && 'opacity' in mesh.material) {
          (mesh.material as any).opacity = opacity;
        }
        
        if (progress >= 1.0) {
          mesh.position.set(toPosition.x, toPosition.y, toPosition.z);
          if (mesh.material && 'opacity' in mesh.material) {
            (mesh.material as any).opacity = toOpacity;
          }
          resolve();
        }
      });
      
      this.addTween(tweenFn);
    });
  }

  // Camera management

  /**
   * Single entry point for all bounds updates.
   * Stores bounds, recomputes zoom limits, and optionally auto-fits camera.
   */
  setSceneBounds(bounds: SceneBounds, options?: { animate?: boolean; force?: boolean; duration?: number }): Promise<void> {
    this.contentBounds = { ...bounds };
    this.bounds = this.expandBoundsForCompositionMargin(bounds, this.MAX_COMPOSITION_MARGIN_RATIO);
    this.recomputeZoomLimits();

    // The view is held on an item; new bounds must not pull it away
    if (this.focusLock) {
      return Promise.resolve();
    }

    const shouldFit = this.cameraMode === 'auto-fit' || options?.force;
    if (!shouldFit) {
      this.clampCameraToBounds();
      return Promise.resolve();
    }

    this.cameraMode = 'auto-fit';
    const targetX = (bounds.minX + bounds.maxX) * 0.5;
    const targetY = (bounds.minY + bounds.maxY) * 0.5;
    const defaultFitBounds = this.expandBoundsForCompositionMargin(bounds, this.DEFAULT_COMPOSITION_MARGIN_RATIO);
    const targetZ = this.computeFitZWithMargin(
      defaultFitBounds,
      THREE.MathUtils.degToRad(this.camera.fov),
      this.container!.clientWidth / this.container!.clientHeight,
      this.CAM_MARGIN
    );

    if (options?.animate) {
      const startX = this.targetCamX;
      const startY = this.targetCamY;
      const startZ = this.targetCamZ;
      const dur = options.duration ?? 2.4;
      const generation = ++this.camMoveTweenId;

      // Skip if already at target
      if (Math.abs(targetZ - startZ) < 0.01 &&
          Math.abs(targetX - startX) < 0.01 &&
          Math.abs(targetY - startY) < 0.01) {
        return Promise.resolve();
      }

      return new Promise((resolve) => {
        const tweenFn = this.makeTween(dur, (progress: number) => {
          const eased = this.easeOutCubic(progress);
          this.targetCamX = this.lerp(startX, targetX, eased);
          this.targetCamY = this.lerp(startY, targetY, eased);
          this.targetCamZ = this.lerp(startZ, targetZ, eased);

          if (progress >= 1.0) {
            this.targetCamX = targetX;
            this.targetCamY = targetY;
            this.targetCamZ = targetZ;
            resolve();
          }
        });
        this.addTween(this.supersedable(tweenFn, () => generation === this.camMoveTweenId, resolve));
      });
    } else {
      this.targetCamX = targetX;
      this.targetCamY = targetY;
      this.targetCamZ = targetZ;
      return Promise.resolve();
    }
  }

  private expandBoundsForCompositionMargin(bounds: SceneBounds, ratio: number): SceneBounds {
    const width = Math.max(1, bounds.maxX - bounds.minX);
    const height = Math.max(1, bounds.maxY - bounds.minY);
    const marginX = width * ratio;
    const marginY = height * ratio;

    return {
      minX: bounds.minX - marginX,
      maxX: bounds.maxX + marginX,
      minY: bounds.minY - marginY,
      maxY: bounds.maxY + marginY,
    };
  }

  /**
   * Derive min/max camera Z from current content bounds and viewport.
   */
  private recomputeZoomLimits(): void {
    if (!this.camera || !this.container) return;
    if (this.container.clientWidth === 0 || this.container.clientHeight === 0) return;

    const fovY = THREE.MathUtils.degToRad(this.camera.fov);
    const aspect = this.container.clientWidth / this.container.clientHeight;

    // Max zoom-out: everything fits in viewport
    this.computedMaxCamZ = this.computeFitZWithMargin(this.bounds, fovY, aspect, this.CAM_MARGIN);

    // Max zoom-in: single photo fills viewport
    const singlePhotoBounds: SceneBounds = {
      minX: -this.PHOTO_W / 2, maxX: this.PHOTO_W / 2,
      minY: -this.PHOTO_H / 2, maxY: this.PHOTO_H / 2,
    };
    this.computedMinCamZ = this.computeFitZWithMargin(singlePhotoBounds, fovY, aspect, 0);

    // Safety: ensure min <= max
    if (this.computedMinCamZ > this.computedMaxCamZ) {
      this.computedMinCamZ = this.computedMaxCamZ;
    }

    // Keep camera far plane beyond the max zoom-out distance so geometry is never clipped
    const requiredFar = this.computedMaxCamZ * 2;
    if (this.camera.far < requiredFar) {
      this.camera.far = requiredFar;
      this.camera.updateProjectionMatrix();
    }
  }

  /**
   * Enable or disable user camera controls
   */
  setUserControlEnabled(enabled: boolean): void {
    this.userControlEnabled = enabled;
  }

  /**
   * Switch camera between auto-fit and user-controlled modes.
   */
  setCameraMode(mode: 'auto-fit' | 'user-controlled'): void {
    this.cameraMode = mode;
    if (mode === 'auto-fit') {
      this.setSceneBounds(this.contentBounds, { force: true });
    }
  }

  /**
   * Reset camera view to fit all content
   */
  resetCameraView(animated = true, durationSec = 0.5): Promise<void> {
    if (this.focusLock) {
      // "Fit" means the locked item's framing while the view is held on it
      return this.zoomLocked(Infinity, animated ? durationSec : 0);
    }
    return this.setSceneBounds(this.contentBounds, { animate: animated, force: true, duration: durationSec });
  }

  /**
   * Current camera roll in radians.
   */
  getCameraRoll(): number {
    return this.camRoll;
  }

  /**
   * Set the camera roll immediately (radians). Used to restore an unrolled
   * camera when demo mode is cut short.
   */
  setCameraRoll(roll: number): void {
    this.camRoll = roll;
    this.wakeUpRenderLoop();
  }

  /**
   * Smoothly roll the camera around the view axis to the given angle (radians).
   */
  animateCameraRoll(roll: number, durationSec: number): Promise<void> {
    const startRoll = this.camRoll;
    const generation = ++this.camRollTweenId;

    if (durationSec <= 0.01 || Math.abs(roll - startRoll) < 1e-4) {
      this.setCameraRoll(roll);
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      const tweenFn = this.makeTween(durationSec, (progress: number) => {
        const eased = this.easeInOutCubic(progress);
        this.camRoll = this.lerp(startRoll, roll, eased);

        if (progress >= 1.0) {
          this.camRoll = roll;
          resolve();
        }
      });

      this.addTween(this.supersedable(tweenFn, () => generation === this.camRollTweenId, resolve));
    });
  }

  /**
   * Wrap a tween so it drops out the moment a newer animation of the same kind
   * takes over, resolving its promise rather than leaving the caller hanging.
   */
  private supersedable(tweenFn: TweenFn, isCurrent: () => boolean, resolve: () => void): TweenFn {
    return (dt: number) => {
      if (!isCurrent()) {
        resolve();
        return true;
      }
      return tweenFn(dt);
    };
  }


  /**
   * Zoom camera by a factor at a specific screen point
   * Simple and direct: anchor to cursor position
   */
  zoomAtPoint(factor: number, screenX: number, screenY: number): void {
    if (!this.userControlEnabled) return;
    if (this.focusLock) {
      void this.zoomLocked(this.targetCamZ * factor, 0);
      return;
    }
    if (this.cameraMode === 'auto-fit') this.cameraMode = 'user-controlled';

    const rect = this.container!.getBoundingClientRect();
    const ndcX = ((screenX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((screenY - rect.top) / rect.height) * 2 + 1;

    // Where does this screen point hit the world plane NOW?
    const worldBefore = this.projectScreenToWorld(ndcX, ndcY, this.targetCamX, this.targetCamY, this.targetCamZ);

    // Apply zoom
    const newZ = THREE.MathUtils.clamp(this.targetCamZ * factor, this.computedMinCamZ, this.computedMaxCamZ);
    this.targetCamZ = newZ;

    // Where does this screen point hit the world plane AFTER zoom?
    const worldAfter = this.projectScreenToWorld(ndcX, ndcY, this.targetCamX, this.targetCamY, this.targetCamZ);

    // Pan camera to keep cursor pointing at same world location
    this.targetCamX += (worldBefore.x - worldAfter.x);
    this.targetCamY += (worldBefore.y - worldAfter.y);

    this.clampCameraToBounds();
    this.wakeUpRenderLoop();
  }

  /**
   * Wake up the render loop (used when scene becomes active)
   */
  private wakeUpRenderLoop(): void {
    this.isSceneIdle = false;
  }

  /**
   * Calculate rotation angle for a photo based on plausibility and favorable_future metadata
   * Returns rotation in radians
   */
  private calculatePhotoRotation(photoData: PhotoData): number {
    const metadata = photoData.metadata;
    const plausibility = metadata['plausibility'];
    const favorableFuture = metadata['_svgZoneFavorableFuture'] as string | undefined || metadata['favorable_future'];
    
    // If either value is missing, use stable random rotation
    if (plausibility === undefined || plausibility === null || !favorableFuture) {
      // Suppress verbose logging - this is expected for items without evaluation data yet
      return this.getStableRandomRotation(photoData.id);
    }
    
    // Normalize plausibility to 0-1 range (0=preposterous, 100=projected)
    // Expected values: 0, 25, 50, 75, 100
    const normalizedPlausibility = plausibility / 100;
    
    // Maximum rotation at extremes (32 degrees in radians)
    const maxRotationDeg = 32;
    const maxRotationRad = THREE.MathUtils.degToRad(maxRotationDeg);
    
    // Calculate base rotation based on plausibility
    // At plausibility=0 (preposterous): full rotation
    // At plausibility=100 (projected): no rotation
    const rotationMagnitude = (1 - normalizedPlausibility) * maxRotationRad;
    
    // Apply direction based on favorable_future
    // "favor" -> positive rotation, "prevent" -> negative rotation
    const favorableFutureLower = favorableFuture.toLowerCase().trim();
    const isFavor = favorableFutureLower === 'favor' || favorableFutureLower === 'favorable' || 
            favorableFutureLower === 'prefer' || favorableFutureLower === 'preferred' ||
            favorableFutureLower === 'mostly prefer' || favorableFutureLower === 'prefer-ish' || favorableFutureLower === 'yes';
    const isPrevent = favorableFutureLower === 'prevent' || favorableFutureLower === 'prevented' || 
              favorableFutureLower === 'unfavorable' || favorableFutureLower === 'mostly prevent' ||
              favorableFutureLower === 'prevent-ish' || favorableFutureLower === 'no';
    const isUncertain = favorableFutureLower === 'uncertain' || favorableFutureLower === 'unsure';
    
    if (isUncertain) {
      // Uncertain items should have no rotation (neutral)
      return 0;
    }
    
    if (!isFavor && !isPrevent) {
      // Unknown favorable_future value, don't rotate
      console.warn('[ROTATION] Unknown favorable_future value:', favorableFuture, 'for photo:', photoData.id);
      return this.getStableRandomRotation(photoData.id);
    }
    
    const finalRotation = isFavor ? rotationMagnitude : -rotationMagnitude;

    return finalRotation;
  }

  /**
   * Calculate evaluation rotation (based on plausibility/favorable_future, ignoring cluster rotation)
   * Used when fisheye is active to override cluster rotation
   */
  private calculateEvaluationRotation(photoData: PhotoData): number {
    const metadata = photoData.metadata;
    const plausibility = metadata['plausibility'];
    const favorableFuture = metadata['_svgZoneFavorableFuture'] as string | undefined || metadata['favorable_future'];
    
    // If either value is missing, use stable random rotation
    if (plausibility === undefined || plausibility === null || !favorableFuture) {
      return this.getStableRandomRotation(photoData.id);
    }
    
    // Normalize plausibility to 0-1 range (0=preposterous, 100=projected)
    const normalizedPlausibility = plausibility / 100;
    
    // Maximum rotation at extremes (32 degrees in radians)
    const maxRotationDeg = 32;
    const maxRotationRad = THREE.MathUtils.degToRad(maxRotationDeg);
    
    // Calculate base rotation based on plausibility
    const rotationMagnitude = (1 - normalizedPlausibility) * maxRotationRad;
    
    // Apply direction based on favorable_future
    const favorableFutureLower = favorableFuture.toLowerCase().trim();
    const isFavor = favorableFutureLower === 'favor' || favorableFutureLower === 'favorable' || 
            favorableFutureLower === 'prefer' || favorableFutureLower === 'preferred' ||
            favorableFutureLower === 'mostly prefer' || favorableFutureLower === 'prefer-ish';
    const isPrevent = favorableFutureLower === 'prevent' || favorableFutureLower === 'prevented' || 
              favorableFutureLower === 'unfavorable' || favorableFutureLower === 'mostly prevent' ||
              favorableFutureLower === 'prevent-ish';
    
    if (!isFavor && !isPrevent) {
      return this.getStableRandomRotation(photoData.id);
    }
    
    return isFavor ? rotationMagnitude : -rotationMagnitude;
  }

  /**
   * Get a stable random rotation offset for natural layout
   * Returns -1°, 0°, or +1° in radians, consistent for the same photo ID
   */
  private getStableRandomRotation(photoId: string): number {
    // Simple hash of photo ID to get consistent random value
    let hash = 0;
    for (let i = 0; i < photoId.length; i++) {
      hash = ((hash << 5) - hash) + photoId.charCodeAt(i);
      hash = hash & hash; // Convert to 32bit integer
    }
    
    // Map hash to -1, 0, or +1 degrees
    const offset = (Math.abs(hash) % 3) - 1; // Results in -1, 0, or 1
    return THREE.MathUtils.degToRad(offset);
  }

  /**
   * Project a screen coordinate to world space at Z=0 plane
   * camX, camY, camZ: camera position
   * ndcX, ndcY: normalized device coordinates
   */
  private projectScreenToWorld(ndcX: number, ndcY: number, camX: number, camY: number, camZ: number): THREE.Vector3 {
    // Field of view
    const vFOV = THREE.MathUtils.degToRad(this.camera.fov);
    const height = 2 * Math.tan(vFOV / 2) * camZ;
    const width = height * this.camera.aspect;
    
    // World position on Z=0 plane
    const worldX = camX + (ndcX * width / 2);
    const worldY = camY + (ndcY * height / 2);
    
    return new THREE.Vector3(worldX, worldY, 0);
  }

  /**
   * Pan camera by pixel amount
   */
  panCamera(deltaX: number, deltaY: number): void {
    if (!this.userControlEnabled || this.focusLock) return;
    if (this.cameraMode === 'auto-fit') this.cameraMode = 'user-controlled';

    const rect = this.container!.getBoundingClientRect();
    // Convert pixel deltas to world space
    const worldDeltaX = (deltaX / rect.width) * 2 * this.getVisibleWidth();
    const worldDeltaY = (deltaY / rect.height) * 2 * this.getVisibleHeight();
    
    // Apply pan sensitivity multiplier if set
    const panSensitivity = this.panSensitivityMultiplier;
    
    this.targetCamX -= worldDeltaX * panSensitivity;
    this.targetCamY += worldDeltaY * panSensitivity;

    this.clampCameraToBounds();
  }

  /**
   * Get visible world width at current zoom level
   */
  private getVisibleWidth(): number {
    const vFOV = THREE.MathUtils.degToRad(this.camera.fov);
    const height = 2 * Math.tan(vFOV / 2) * this.targetCamZ;
    const width = height * this.camera.aspect;
    return width / 2;
  }

  /**
   * Get visible half-width in world units at a specific depth from camera
   */
  private getVisibleWidthAtDepth(depth: number): number {
    const vFOV = THREE.MathUtils.degToRad(this.camera.fov);
    const height = 2 * Math.tan(vFOV / 2) * depth;
    const width = height * this.camera.aspect;
    return width / 2;
  }

  /**
   * Get visible world height at current zoom level
   */
  private getVisibleHeight(): number {
    const vFOV = THREE.MathUtils.degToRad(this.camera.fov);
    const height = 2 * Math.tan(vFOV / 2) * this.targetCamZ;
    return height / 2;
  }

  /**
   * Keep the camera target inside scene bounds (with margin) without hard snaps.
   * Uses a soft clamp (lerp toward clamped value) so the motion stays eased.
   */
  private clampCameraToBounds(): void {
    if (!Number.isFinite(this.bounds.minX) || !Number.isFinite(this.bounds.maxX) ||
        !Number.isFinite(this.bounds.minY) || !Number.isFinite(this.bounds.maxY)) {
      return;
    }

    // Clamp zoom first to avoid negative widths/heights
    this.targetCamZ = THREE.MathUtils.clamp(this.targetCamZ, this.computedMinCamZ, this.computedMaxCamZ);

    // A locked view is placed on its item, which may sit near the map's edge
    if (this.focusLock) {
      return;
    }

    const halfWidth = this.getVisibleWidth();
    const halfHeight = this.getVisibleHeight();

    // Allow a small overscroll then ease back to avoid jump-cuts
    const softMargin = this.CAM_MARGIN * 0.5;
    const minX = this.bounds.minX - this.CAM_MARGIN + halfWidth;
    const maxX = this.bounds.maxX + this.CAM_MARGIN - halfWidth;
    const minY = this.bounds.minY - this.CAM_MARGIN + halfHeight;
    const maxY = this.bounds.maxY + this.CAM_MARGIN - halfHeight;

    const desiredX = (minX > maxX)
      ? (this.bounds.minX + this.bounds.maxX) * 0.5
      : THREE.MathUtils.clamp(this.targetCamX, minX, maxX);
    const desiredY = (minY > maxY)
      ? (this.bounds.minY + this.bounds.maxY) * 0.5
      : THREE.MathUtils.clamp(this.targetCamY, minY, maxY);

    // If inside a soft window, keep current target; otherwise ease toward clamp
    const softMinX = minX - softMargin;
    const softMaxX = maxX + softMargin;
    const softMinY = minY - softMargin;
    const softMaxY = maxY + softMargin;

    const outsideX = this.targetCamX < softMinX || this.targetCamX > softMaxX;
    const outsideY = this.targetCamY < softMinY || this.targetCamY > softMaxY;

    const ease = 0.25; // Higher = faster snap; lower = smoother
    if (outsideX) {
      this.targetCamX = this.lerp(this.targetCamX, desiredX, ease);
    }
    if (outsideY) {
      this.targetCamY = this.lerp(this.targetCamY, desiredY, ease);
    }
  }

  /**
   * Convert screen coordinates to world coordinates at a given depth
   * Used for non-zoom operations (drag detection, hotspot finding)
   */
  private screenToWorld(x: number, y: number, depth: number): THREE.Vector3 {
    const vector = new THREE.Vector3(x, y, 0.5);
    vector.unproject(this.camera);
    
    const dir = vector.sub(this.camera.position).normalize();
    const distance = (depth - this.camera.position.z) / dir.z;
    
    return this.camera.position.clone().add(dir.multiplyScalar(distance));
  }

  getCameraSpawnZ(): number {
    return this.camera.position.z - this.zSpawn;
  }

  /**
   * Get the current target camera Z (zoom distance).
   */
  getTargetCameraZ(): number {
    return this.targetCamZ;
  }

  /**
   * Convert world-space coordinates (X, Y on the Z=0 plane) to screen-space pixel coordinates.
   * Returns null if the renderer is not initialized or the container is not available.
   */
  worldToScreen(worldX: number, worldY: number): { x: number; y: number } | null {
    if (!this.camera || !this.container || !this.isInitialized) return null;
    const vector = new THREE.Vector3(worldX, worldY, 0);
    vector.project(this.camera);
    const rect = this.container.getBoundingClientRect();
    return {
      x: (vector.x * 0.5 + 0.5) * rect.width,
      y: (-(vector.y) * 0.5 + 0.5) * rect.height,
    };
  }

  /**
   * Register a callback to be invoked on every render frame.
   * Returns an unregister function – call it to stop receiving callbacks.
   */
  addFrameCallback(cb: () => void): () => void {
    this.frameCallbacks.add(cb);
    return () => this.frameCallbacks.delete(cb);
  }

  /**
   * Focus on item from "show on map" click with smooth flyTo animation:
   * Smoothly pan to item position and zoom so item height fills 50% of screen
   */
  async focusOnItemFromShowOnMap(x: number, y: number, photoData?: PhotoData): Promise<void> {
    
    // Disable fisheye for entire animation
    this.disableFisheyeForZoom();
    this.fisheyeAnimationLock = true;
    this.fisheyeResumeOnPointer = false;

    const targetZoomZ = (photoData && photoData.mesh)
      ? this.computeFocusZForItem(photoData, 0.5, true)
      : THREE.MathUtils.clamp(this.targetCamZ * 0.25, this.computedMinCamZ, this.computedMaxCamZ);

    // Single unified animation: pan + zoom together (1.25 seconds with smooth easing)
    await this.animateCameraToZoomLevel(x, y, targetZoomZ, 1.25);
  }

  /**
   * Camera Z at which an item fills the given fraction of the viewport height.
   *
   * @param fillRatio Fraction of the viewport height the item should occupy (0-1)
   * @param useTiltedFootprint When true, measures the item's rotated bounding box —
   *   the right frame for an unrolled camera. When false, uses the item's true
   *   height, valid once the camera roll matches the item's own rotation.
   */
  computeFocusZForItem(photoData: PhotoData, fillRatio: number, useTiltedFootprint: boolean): number {
    let itemHeight = this.PHOTO_H;

    if (useTiltedFootprint && photoData.mesh) {
      const bbox = new THREE.Box3().setFromObject(photoData.mesh);
      itemHeight = bbox.max.y - bbox.min.y;
    }

    // At distance Z the visible height is 2 * Z * tan(FOV/2), and we want
    // itemHeight = fillRatio * visibleHeight
    const fovRad = THREE.MathUtils.degToRad(this.FOV_DEG);
    const targetZ = itemHeight / (2 * Math.max(0.01, fillRatio) * Math.tan(fovRad / 2));

    return THREE.MathUtils.clamp(targetZ, this.computedMinCamZ, this.computedMaxCamZ);
  }

  /**
   * Camera target and distance that frame an item together with the headroom
   * above it, on an unrolled camera.
   *
   * The item's rectangle is extended upward, in its own frame, by `headroomRatio`
   * of its width – the room demo mode's string, clips and labels take above its
   * top edge. The rotated rectangle's screen-aligned bounds are then fitted so
   * they fill `fillRatio` of the viewport in whichever dimension is tighter
   * (a steeply tilted item is nearly as wide as it is tall, which matters on a
   * portrait screen), and the target is the centre of those bounds, so the whole
   * composition sits centred rather than the item alone.
   *
   * Null if the item has no mesh yet.
   */
  computeFocusFrame(photoData: PhotoData, fillRatio: number, headroomRatio: number): { x: number; y: number; z: number } | null {
    if (!photoData.mesh) {
      return null;
    }
    const { minX, maxX, minY, maxY } = this.itemFootprintBounds(photoData.mesh, headroomRatio);

    // At distance Z the visible height is 2 * Z * tan(FOV/2) and the visible
    // width that times the aspect; fit whichever needs the greater distance
    const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(this.FOV_DEG) / 2);
    const fill = Math.max(0.01, fillRatio);
    const zForHeight = (maxY - minY) / (2 * fill * tanHalfFov);
    const zForWidth = (maxX - minX) / (2 * fill * tanHalfFov * this.camera.aspect);

    return {
      x: (minX + maxX) / 2,
      y: (minY + maxY) / 2,
      z: THREE.MathUtils.clamp(Math.max(zForHeight, zForWidth), this.computedMinCamZ, this.computedMaxCamZ),
    };
  }

  /**
   * World-space, screen-aligned bounds of an item's rotated rectangle, extended
   * upward in its own frame by `headroomRatio` of its width.
   */
  private itemFootprintBounds(mesh: THREE.Mesh, headroomRatio: number): { minX: number; maxX: number; minY: number; maxY: number } {
    const geometry = mesh.geometry;
    if (!geometry.boundingBox) {
      geometry.computeBoundingBox();
    }
    const box = geometry.boundingBox!;
    const headroom = (box.max.x - box.min.x) * headroomRatio;
    mesh.updateMatrixWorld(true);

    const corners = [
      [box.min.x, box.min.y],
      [box.max.x, box.min.y],
      [box.max.x, box.max.y + headroom],
      [box.min.x, box.max.y + headroom],
    ].map(([x, y]) => new THREE.Vector3(x, y, 0).applyMatrix4(mesh.matrixWorld));

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const corner of corners) {
      minX = Math.min(minX, corner.x);
      maxX = Math.max(maxX, corner.x);
      minY = Math.min(minY, corner.y);
      maxY = Math.max(maxY, corner.y);
    }
    return { minX, maxX, minY, maxY };
  }

  /**
   * Hold the view on an item: frame it in the part of the screen the insets
   * leave free, and from then on allow no panning and zooming only in, around
   * the item, until {@link unlockFocus}. Item dragging is off too.
   *
   * @param insets The pixels a panel covers; read again on every zoom and resize.
   */
  lockFocusOnItem(photoId: string, insets: () => ScreenInsets, durationSec = 0.6): Promise<void> {
    this.focusLock = { photoId, insets };
    this.isPanning = false;
    this.cameraMode = 'user-controlled';
    return this.zoomLocked(Infinity, durationSec);
  }

  /** Let the view go again. The camera stays where it is. */
  unlockFocus(): void {
    this.focusLock = null;
  }

  /**
   * Move the locked view to the given distance, clamped between the closest
   * zoom and the item's framing, keeping the item centred in the free area.
   * Supersedes any camera animation in flight.
   */
  private zoomLocked(targetZ: number, durationSec: number): Promise<void> {
    const frame = this.focusLockFrame(targetZ);
    if (!frame) {
      return Promise.resolve();
    }
    this.wakeUpRenderLoop();
    return this.animateCameraToZoomLevel(frame.x, frame.y, frame.z, durationSec);
  }

  /**
   * Camera target that puts the locked item's centre at the centre of the free
   * area, at `targetZ` clamped so the item never fills less than its framing.
   * Null when nothing is locked or the item has no mesh.
   */
  private focusLockFrame(targetZ: number): { x: number; y: number; z: number } | null {
    const lock = this.focusLock;
    const mesh = lock ? this.photoIdToMesh.get(lock.photoId) : undefined;
    if (!lock || !mesh || !this.container) {
      return null;
    }

    const { minX, maxX, minY, maxY } = this.itemFootprintBounds(mesh, 0);
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    const insets = lock.insets();
    const freeWidth = Math.max(1, width - insets.left - insets.right);
    const freeHeight = Math.max(1, height - insets.top - insets.bottom);

    // The framing: the item fills FOCUS_LOCK_FILL of the free area in its tighter dimension
    const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(this.FOV_DEG) / 2);
    const fill = ThreeRendererService.FOCUS_LOCK_FILL;
    const zForHeight = (maxY - minY) / (2 * fill * (freeHeight / height) * tanHalfFov);
    const zForWidth = (maxX - minX) / (2 * fill * (freeWidth / width) * tanHalfFov * this.camera.aspect);
    const framingZ = THREE.MathUtils.clamp(Math.max(zForHeight, zForWidth), this.computedMinCamZ, this.computedMaxCamZ);
    const z = THREE.MathUtils.clamp(targetZ, this.computedMinCamZ, framingZ);

    // Offset the camera so the item's centre lands on the free area's centre
    const ndcX = ((insets.left + freeWidth / 2) / width) * 2 - 1;
    const ndcY = 1 - ((insets.top + freeHeight / 2) / height) * 2;
    const halfHeight = z * tanHalfFov;
    const halfWidth = halfHeight * this.camera.aspect;
    return {
      x: (minX + maxX) / 2 - ndcX * halfWidth,
      y: (minY + maxY) / 2 - ndcY * halfHeight,
      z,
    };
  }

  /**
   * Smoothly pan and zoom the camera to a world position, keeping the fisheye
   * effect disabled for the duration. Used by the demo mode focus cycle.
   */
  focusCameraOn(
    x: number,
    y: number,
    targetZ: number,
    durationSec: number,
    easing?: (progress: number) => number
  ): Promise<void> {
    // Hold the camera against auto-fit: a photo arriving mid-flight must not
    // yank the view back to the full canvas
    this.cameraMode = 'user-controlled';
    this.disableFisheyeForZoom();
    this.fisheyeAnimationLock = true;
    this.fisheyeResumeOnPointer = false;

    return this.animateCameraToZoomLevel(x, y, targetZ, durationSec, easing);
  }

  /**
   * Animate camera to a specific zoom level while keeping fisheye disabled
   * Fisheye will only re-enable if the camera zooms back out beyond the target level
   */
  /**
   * @param easing Maps tween time (0-1) to progress; ease-in-out cubic by default.
   *   May overshoot 1 for a settle past the target, as a CSS bezier can.
   */
  private animateCameraToZoomLevel(
    x: number,
    y: number,
    targetZ: number,
    durationSec: number,
    easing: (progress: number) => number = (progress) => this.easeInOutCubic(progress)
  ): Promise<void> {
    const generation = ++this.camMoveTweenId;

    return new Promise((resolve) => {
      const startX = this.targetCamX;
      const startY = this.targetCamY;
      const startZ = this.targetCamZ;
      const clampedZ = THREE.MathUtils.clamp(targetZ, this.computedMinCamZ, this.computedMaxCamZ);


      if (durationSec <= 0.01) {
        this.targetCamX = x;
        this.targetCamY = y;
        this.targetCamZ = clampedZ;
        resolve();
        return;
      }

      const tweenFn = this.makeTween(durationSec, (progress: number) => {
        const eased = easing(progress);
        this.targetCamX = this.lerp(startX, x, eased);
        this.targetCamY = this.lerp(startY, y, eased);
        this.targetCamZ = this.lerp(startZ, clampedZ, eased);

        if (progress >= 1.0) {
          this.targetCamX = x;
          this.targetCamY = y;
          this.targetCamZ = clampedZ;
          this.fisheyeResumeOnPointer = this.fisheyeEnabledSignal;
          resolve();
        }
      });

      this.addTween(this.supersedable(tweenFn, () => generation === this.camMoveTweenId, resolve));
    });
  }

  getCurrentBounds(): Readonly<SceneBounds> {
    return { ...this.bounds };
  }

  // Fisheye Effect API
  enableFisheyeEffect(enabled: boolean): void {
    this.fisheyeEnabled = enabled;
    this.fisheyeEnabledSignal = enabled; // Track original request
    if (!enabled) {
      // Reset all affected meshes to their original state
      this.resetAllFisheyeEffects();
    }
  }

  setThematicFisheyeEffectsEnabled(enabled: boolean): void {
    this.thematicFisheyeEffectsEnabled = enabled;
    if (!enabled) {
      this.resetFisheyeTaxonomyOpacityDimming();
    }
  }

  /**
   * Enable or disable performance monitoring
   * When enabled, logs FPS, render count, and culling stats every second
   */
  enablePerformanceMonitoring(enabled: boolean): void {
    this.performanceMonitoring = enabled;
    if (enabled) {
      this.frameCount = 0;
      this.renderCount = 0;
      this.skippedFrames = 0;
      this.lastFpsUpdate = performance.now();
    }
  }

  /**
   * Get current performance metrics
   */
  getPerformanceMetrics() {
    return {
      fps: this.currentFps,
      visibleMeshes: this.visibleMeshCount,
      totalMeshes: this.totalMeshCount,
      isIdle: this.isSceneIdle,
      isMonitoring: this.performanceMonitoring
    };
  }

  isFisheyeEnabled(): boolean {
    return this.fisheyeEnabled;
  }

  /**
   * True only when fisheye is currently active on at least one mesh.
   * This is stricter than "enabled" and avoids treating idle fisheye mode
   * as a layering override condition.
   */
  isFisheyeAffectingAnyMesh(): boolean {
    return this.fisheyeEnabled && this.hasUserInteracted && this.fisheyeAffectedMeshes.size > 0;
  }

  isDraggingItem(): boolean {
    return this.isDragging;
  }

  isHoveringItem(): Signal<boolean> {
    return this.hoveredItemSignal;
  }

  setFisheyeConfig(config: { radius?: number; magnification?: number; distortion?: number; zoomRelative?: number; maxHeight?: number; viewportHeight?: number; cameraZ?: number; fov?: number }): void {
    // Pass all config parameters to fisheye service
    // Also pass current camera state for zoom-agnostic calculations
    this.fisheyeService.setConfig({
      ...config,
      cameraZ: config.cameraZ ?? this.targetCamZ,
      fov: config.fov ?? this.FOV_DEG
    });
  }

  getFisheyeConfig() {
    return this.fisheyeService.getConfig();
  }

  // Animation system
  addTween(tweenFn: TweenFn): void {
    this.activeTweens.push(tweenFn);
    // Wake up the render loop when adding a tween
    this.isSceneIdle = false;
  }

  runTween(tweenFn: TweenFn): Promise<void> {
    return new Promise((resolve) => {
      this.activeTweens.push((dt) => {
        const finished = tweenFn(dt);
        if (finished) { 
          resolve(); 
          return true; 
        }
        return false;
      });
    });
  }

  makeTween(durationSec: number, onUpdate: (progress: number) => void): TweenFn {
    let elapsed = 0;
    return (dt: number) => {
      elapsed += dt;
      const progress = this.clamp01(elapsed / durationSec);
      onUpdate(progress);
      return progress >= 1.0;
    };
  }

  // Utility methods for animations
  expandBounds(centerX: number, centerY: number, width: number, height: number): void {
    const halfW = width * 0.5;
    const halfH = height * 0.5;
    this.bounds.minX = Math.min(this.bounds.minX, centerX - halfW);
    this.bounds.maxX = Math.max(this.bounds.maxX, centerX + halfW);
    this.bounds.minY = Math.min(this.bounds.minY, centerY - halfH);
    this.bounds.maxY = Math.max(this.bounds.maxY, centerY + halfH);
  }

  // Easing functions
  easeOutCubic(t: number): number {
    t = this.clamp01(t);
    return 1 - Math.pow(1 - t, 2);
  }

  easeInOutCubic(t: number): number {
    t = this.clamp01(t);
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  }

  easeOutBack(t: number, s = 1.70158): number {
    t = this.clamp01(t);
    return 1 + (s + 1) * Math.pow(t - 1, 3) + s * Math.pow(t - 1, 2);
  }

  lerp(a: number, b: number, t: number): number {
    return THREE.MathUtils.lerp(a, b, t);
  }

  damp(current: number, target: number, lambda: number, deltaTime: number): number {
    return THREE.MathUtils.lerp(current, target, 1 - Math.exp(-lambda * deltaTime));
  }

  // Fisheye Effect Helper Methods
  
  /**
   * Disable fisheye immediately on zoom and re-enable once zoom completes
   */
  private disableFisheyeForZoom(): void {
    // Disable fisheye immediately
    if (this.fisheyeEnabled) {
      this.fisheyeEnabled = false;
      // Reset all affected meshes to their original non-fisheye scale/position
      this.resetAllFisheyeEffects();
    }
  }

  /**
   * Re-enable fisheye after zoom action completes
   */
  private reEnableFisheyeAfterZoom(): void {
    if (this.fisheyeEnabledSignal) {
      this.fisheyeEnabled = true;
      this.fisheyeResumeOnPointer = false;
    }
  }
  
  private applyFisheyeEffect(): void {
    const viewportHeight = this.container?.clientHeight ?? window.innerHeight;

    this.fisheyeService.setConfig({
      cameraZ: this.targetCamZ,
      fov: this.FOV_DEG,
      viewportHeight: viewportHeight
    });

    // Exit early only when fisheye is disabled.
    if (!this.fisheyeEnabled) {
      this.topFisheyeMesh = null;
      this.resetFisheyeTaxonomyOpacityDimming();
      return;
    }

    // Get the world position of the mouse cursor
    const worldPos = this.screenToWorld(this.mouse.x, this.mouse.y, 0);
    this.fisheyeFocusPoint.set(worldPos.x, worldPos.y, 0);

    // Clear previously affected meshes
    const previouslyAffected = new Set(this.fisheyeAffectedMeshes);
    this.fisheyeAffectedMeshes.clear();

    // Apply fisheye effect to all meshes in the scene
    const config = this.fisheyeService.getConfig();

    // If current zoom already makes photos taller than the fisheye maxHeight, skip fisheye
    if (config.maxHeight !== undefined && viewportHeight > 0) {
      const vFOV = (this.FOV_DEG * Math.PI) / 180;
      const visibleHeightWorld = 2 * Math.tan(vFOV / 2) * this.targetCamZ;
      const pxPerWorldUnit = viewportHeight / Math.max(1, visibleHeightWorld);
      const photoHeightPx = this.PHOTO_H * pxPerWorldUnit;
      const photoHeightVh = (photoHeightPx / viewportHeight) * 100;
      if (photoHeightVh >= config.maxHeight) {
        for (const mesh of previouslyAffected) {
          const photoData = this.meshToPhotoData.get(mesh);
          if (photoData && photoData.currentPosition) {
            mesh.position.set(
              photoData.currentPosition.x,
              photoData.currentPosition.y,
              photoData.currentPosition.z
            );
          } else if (this.meshOriginalStates.has(mesh)) {
            const originalState = this.meshOriginalStates.get(mesh)!;
            mesh.position.copy(originalState.position);
          }

          mesh.scale.set(1, 1, 1);
          this.restoreBaseRenderOrder(mesh, photoData);

          if (mesh.userData['originalRotation'] !== undefined) {
            mesh.rotation.z = mesh.userData['originalRotation'];
            mesh.userData['originalRotation'] = undefined;
          }

          if (mesh.userData['shadowMesh']) {
            this.scene.remove(mesh.userData['shadowMesh']);
            mesh.userData['shadowMesh'] = null;
          }
        }

        this.topFisheyeMesh = null;
        this.resetFisheyeTaxonomyOpacityDimming();
        return; // Disable fisheye when zoomed in beyond fisheye extent
      }
    }

    const effectRadiusSquared = config.radius * config.radius; // Use squared distance to avoid sqrt
    let topMesh: THREE.Mesh | null = null;
    let topRenderOrder = -Infinity;
    
    this.root.children.forEach((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) return;

      // Skip filtered/transparent items: they are intentionally non-interactive.
      if (!this.isMeshInteractive(mesh)) {
        if (previouslyAffected.has(mesh)) {
          const photoData = this.meshToPhotoData.get(mesh);
          if (photoData && photoData.currentPosition) {
            mesh.position.set(
              photoData.currentPosition.x,
              photoData.currentPosition.y,
              photoData.currentPosition.z
            );
          } else if (this.meshOriginalStates.has(mesh)) {
            mesh.position.copy(this.meshOriginalStates.get(mesh)!.position);
          }

          mesh.scale.set(1, 1, 1);
          this.restoreBaseRenderOrder(mesh, photoData);

          if (mesh.userData['originalRotation'] !== undefined) {
            mesh.rotation.z = mesh.userData['originalRotation'];
            mesh.userData['originalRotation'] = undefined;
          }

          if (mesh.userData['shadowMesh']) {
            this.scene.remove(mesh.userData['shadowMesh']);
            mesh.userData['shadowMesh'] = null;
          }
        }
        return;
      }

      // Get the logical position from PhotoData (if available)
      const photoData = this.meshToPhotoData.get(mesh);
      
      // Skip hidden items (animationState === 'hidden')
      if (photoData && photoData.animationState === 'hidden') {
        if (previouslyAffected.has(mesh)) {
          mesh.position.set(
            photoData.currentPosition.x,
            photoData.currentPosition.y,
            photoData.currentPosition.z
          );
          mesh.scale.set(1, 1, 1);
          this.restoreBaseRenderOrder(mesh, photoData);

          if (mesh.userData['originalRotation'] !== undefined) {
            mesh.rotation.z = mesh.userData['originalRotation'];
            mesh.userData['originalRotation'] = undefined;
          }

          if (mesh.userData['shadowMesh']) {
            this.scene.remove(mesh.userData['shadowMesh']);
            mesh.userData['shadowMesh'] = null;
          }
        }
        return;
      }

      let logicalPosition = mesh.position.clone();
      let meshHeight = this.PHOTO_H;
      
      if (photoData) {
        // Use current position from PhotoData for fisheye calculations
        logicalPosition = new THREE.Vector3(
          photoData.currentPosition.x,
          photoData.currentPosition.y,
          photoData.currentPosition.z
        );
        if (photoData.height) {
          meshHeight = photoData.height;
        }
      } else {
        // Fallback to mesh's current position if no PhotoData
        // Store original state if not already stored
        if (!this.meshOriginalStates.has(mesh)) {
          this.meshOriginalStates.set(mesh, {
            position: mesh.position.clone(),
            scale: mesh.scale.clone(),
            renderOrder: mesh.renderOrder
          });
        }
        logicalPosition = this.meshOriginalStates.get(mesh)!.position.clone();
      }

      // Early culling: check squared distance to avoid sqrt calculation
      const dx = logicalPosition.x - this.fisheyeFocusPoint.x;
      const dy = logicalPosition.y - this.fisheyeFocusPoint.y;
      const distanceSquared = dx * dx + dy * dy;
      
      // Skip meshes that are clearly outside the effect radius
      if (distanceSquared > effectRadiusSquared) {
        // Reset if previously affected
        if (previouslyAffected.has(mesh)) {
          mesh.scale.set(1, 1, 1);
          mesh.position.copy(logicalPosition);
          this.restoreBaseRenderOrder(mesh, photoData);
          
          // Restore original rotation (cluster rotation)
          if (mesh.userData['originalRotation'] !== undefined) {
            mesh.rotation.z = mesh.userData['originalRotation'];
            mesh.userData['originalRotation'] = undefined;
          }
          
          // Remove shadow if dragging
          if (this.draggedMesh === mesh && mesh.userData['shadowMesh']) {
            this.scene.remove(mesh.userData['shadowMesh']);
            mesh.userData['shadowMesh'] = null;
          }
        }
        return;
      }

      const effect = this.fisheyeService.calculateEffect(
        logicalPosition, 
        this.fisheyeFocusPoint,
        meshHeight,
        viewportHeight
      );

      if (effect) {
        // Mesh is within fisheye radius - apply effect
        this.fisheyeAffectedMeshes.add(mesh);

        // Override cluster rotation with evaluation rotation when in fisheye
        // Store original rotation if not already stored
        if (!mesh.userData['originalRotation']) {
          mesh.userData['originalRotation'] = mesh.rotation.z;
        }
        
        // Calculate evaluation rotation for fisheye override
        if (photoData) {
          const evaluationRotation = this.calculateEvaluationRotation(photoData);
          mesh.rotation.z = evaluationRotation;
        }

        // Apply scale (magnification)
        let targetScale = effect.scale;
        
        // If dragging, scale back to 1.0 and add drop shadow
        if (this.isDragging && this.draggedMesh === mesh) {
          targetScale = 1.0;
          
          // Add or update drop shadow
          if (!mesh.userData['shadowMesh']) {
            // Create a shadow mesh
            const shadowGeometry = new THREE.PlaneGeometry(1, 1);
            const shadowMaterial = new THREE.MeshBasicMaterial({
              color: 0x000000,
              transparent: true,
              opacity: 0.3,
              depthWrite: false
            });
            const shadowMesh = new THREE.Mesh(shadowGeometry, shadowMaterial);
            shadowMesh.scale.set(mesh.scale.x, mesh.scale.y, 1);
            shadowMesh.position.set(
              mesh.position.x + 20,
              mesh.position.y - 30,
              mesh.position.z - 1
            );
            shadowMesh.renderOrder = (this.FISHEYE_RENDER_ORDER_BASE + effect.renderOrder) - 1;
            this.scene.add(shadowMesh);
            mesh.userData['shadowMesh'] = shadowMesh;
          } else {
            // Update shadow position and scale
            const shadowMesh = mesh.userData['shadowMesh'] as THREE.Mesh;
            shadowMesh.position.set(
              logicalPosition.x + effect.positionOffset.x + 20,
              logicalPosition.y + effect.positionOffset.y - 30,
              logicalPosition.z - 1
            );
            shadowMesh.scale.set(targetScale, targetScale, 1);
            shadowMesh.renderOrder = (this.FISHEYE_RENDER_ORDER_BASE + effect.renderOrder) - 1;
          }
        } else {
          // Not dragging - remove shadow if it exists
          if (mesh.userData['shadowMesh']) {
            this.scene.remove(mesh.userData['shadowMesh']);
            mesh.userData['shadowMesh'] = null;
          }
        }

        // Apply scale with frame-rate-independent damping so heavier layouts
        // don't produce smaller or slower fisheye magnification.
        const currentScale = mesh.scale.x;
        const dampedScale = this.damp(currentScale, targetScale, this.FISHEYE_SCALE_DAMPING, this.fisheyeLastDeltaTime);
        mesh.scale.set(dampedScale, dampedScale, 1);

        // Apply position offset (radial displacement from logical position)
        mesh.position.set(
          logicalPosition.x + effect.positionOffset.x,
          logicalPosition.y + effect.positionOffset.y,
          logicalPosition.z
        );

        if (effect.renderOrder > topRenderOrder) {
          topRenderOrder = effect.renderOrder;
          topMesh = mesh;
        }

        // Apply render order (z-index)
        mesh.renderOrder = this.FISHEYE_RENDER_ORDER_BASE + effect.renderOrder;
      } else {
        // Mesh is outside fisheye radius - reset to logical position
        if (previouslyAffected.has(mesh)) {
          mesh.scale.set(1, 1, 1);
          mesh.position.copy(logicalPosition);
          this.restoreBaseRenderOrder(mesh, photoData);
          
          // Restore original rotation (cluster rotation)
          if (mesh.userData['originalRotation'] !== undefined) {
            mesh.rotation.z = mesh.userData['originalRotation'];
            mesh.userData['originalRotation'] = undefined;
          }
          
          // Remove shadow
          if (mesh.userData['shadowMesh']) {
            this.scene.remove(mesh.userData['shadowMesh']);
            mesh.userData['shadowMesh'] = null;
          }
        }
      }
    });

    this.topFisheyeMesh = topMesh;
    this.applyFisheyeTaxonomyOpacityDimming(topMesh);
  }

  private getMeshOpacity(mesh: THREE.Mesh): number {
    const material = mesh.material;
    if (Array.isArray(material)) {
      for (const mat of material) {
        if ((mat as any).opacity !== undefined) {
          return (mat as any).opacity as number;
        }
      }
      return 1;
    }

    if ((material as any).opacity !== undefined) {
      return (material as any).opacity as number;
    }

    return 1;
  }

  private setMeshOpacity(mesh: THREE.Mesh, opacity: number): void {
    const clamped = THREE.MathUtils.clamp(opacity, 0, 1);
    const material = mesh.material;

    if (Array.isArray(material)) {
      for (const mat of material) {
        if ((mat as any).opacity !== undefined) {
          (mat as any).opacity = clamped;
          (mat as any).transparent = clamped < 1;
          (mat as any).needsUpdate = true;
        }
      }
      return;
    }

    if ((material as any).opacity !== undefined) {
      (material as any).opacity = clamped;
      (material as any).transparent = clamped < 1;
      (material as any).needsUpdate = true;
    }
  }

  private getMeshTaxonomy(mesh: THREE.Mesh): { topics: Set<string>; themes: Set<string>; orderedTopics: string[] } {
    const photoData = this.meshToPhotoData.get(mesh);
    const rawTopics = (photoData?.metadata?.['topics'] as unknown) ?? [];
    const topicList = Array.isArray(rawTopics)
      ? rawTopics.filter((topic): topic is string => typeof topic === 'string' && topic.trim().length > 0)
      : [];

    const topics = new Set(topicList);
    const themes = new Set<string>();
    for (const topic of topicList) {
      const theme = topic.split('/')[0];
      if (theme) themes.add(theme);
    }

    return { topics, themes, orderedTopics: topicList };
  }

  private setsIntersect(a: Set<string>, b: Set<string>): boolean {
    if (a.size === 0 || b.size === 0) return false;
    for (const value of a) {
      if (b.has(value)) return true;
    }
    return false;
  }

  private getTaxonomyAnchorMesh(topMesh: THREE.Mesh | null): THREE.Mesh | null {
    if (!topMesh) return null;

    const topTaxonomy = this.getMeshTaxonomy(topMesh);
    if (topTaxonomy.topics.size > 0 || topTaxonomy.themes.size > 0) {
      return topMesh;
    }

    let best: THREE.Mesh | null = null;
    let bestRenderOrder = -Infinity;
    for (const mesh of this.fisheyeAffectedMeshes) {
      const taxonomy = this.getMeshTaxonomy(mesh);
      if (taxonomy.topics.size === 0 && taxonomy.themes.size === 0) continue;
      if (mesh.renderOrder > bestRenderOrder) {
        bestRenderOrder = mesh.renderOrder;
        best = mesh;
      }
    }

    return best;
  }

  private getActiveFisheyeTaxonomyFocus(): { topMesh: THREE.Mesh; topicId: string | null; themeId: string | null } | null {
    if (!this.thematicFisheyeEffectsEnabled || !this.fisheyeEnabled || !this.topFisheyeMesh) {
      return null;
    }

    const taxonomyAnchorMesh = this.getTaxonomyAnchorMesh(this.topFisheyeMesh);
    if (!taxonomyAnchorMesh) {
      return null;
    }

    const topTaxonomy = this.getMeshTaxonomy(taxonomyAnchorMesh);
    const topicId = topTaxonomy.orderedTopics[0] ?? null;
    const themeId = topicId ? (topicId.split('/')[0] || null) : null;

    if (!topicId && !themeId) {
      return null;
    }

    return {
      topMesh: this.topFisheyeMesh,
      topicId,
      themeId,
    };
  }

  private getTaxonomyHoverDimFactor(mesh: THREE.Mesh, focus: { topicId: string | null; themeId: string | null }): number {
    const meshTaxonomy = this.getMeshTaxonomy(mesh);
    const sharesTopic = !!focus.topicId && meshTaxonomy.topics.has(focus.topicId);
    const sharesTheme = !!focus.themeId && meshTaxonomy.themes.has(focus.themeId);

    if (focus.topicId) {
      return sharesTopic ? 1 : (sharesTheme ? 0.4 : 0.1);
    }

    if (focus.themeId) {
      return sharesTheme ? 1 : 0.1;
    }

    return 1;
  }

  private getFisheyeTaxonomyDimFactor(mesh: THREE.Mesh, focus: { topMesh: THREE.Mesh; topicId: string | null; themeId: string | null }): number {
    if (mesh === focus.topMesh) {
      return 1;
    }

    const meshTaxonomy = this.getMeshTaxonomy(mesh);
    const sharesTopic = !!focus.topicId && meshTaxonomy.topics.has(focus.topicId);
    const sharesTheme = !!focus.themeId && meshTaxonomy.themes.has(focus.themeId);

    return sharesTopic ? 1 : (sharesTheme ? 0.4 : 0.1);
  }

  private refreshTaxonomyOpacityEffects(): void {
    const hoverFocus = this.taxonomyHoverFocus;
    const fisheyeFocus = this.getActiveFisheyeTaxonomyFocus();
    const hasActiveTaxonomyEffect = !!hoverFocus || !!fisheyeFocus;

    if (!hasActiveTaxonomyEffect) {
      for (const [mesh, baseOpacity] of this.taxonomyEffectBaseOpacity.entries()) {
        this.setMeshOpacity(mesh, baseOpacity);
      }

      this.taxonomyEffectBaseOpacity.clear();
      return;
    }

    if (this.taxonomyEffectBaseOpacity.size === 0) {
      for (const child of this.root.children) {
        const mesh = child as THREE.Mesh;
        if (!mesh.isMesh) continue;
        this.taxonomyEffectBaseOpacity.set(mesh, this.getMeshOpacity(mesh));
      }
    }

    for (const child of this.root.children) {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) continue;

      const baseOpacity = this.taxonomyEffectBaseOpacity.get(mesh) ?? this.getMeshOpacity(mesh);
      this.taxonomyEffectBaseOpacity.set(mesh, baseOpacity);

      let dimFactor = 1;

      if (hoverFocus) {
        dimFactor = Math.min(dimFactor, this.getTaxonomyHoverDimFactor(mesh, hoverFocus));
      }

      if (fisheyeFocus) {
        dimFactor = Math.min(dimFactor, this.getFisheyeTaxonomyDimFactor(mesh, fisheyeFocus));
      }

      this.setMeshOpacity(mesh, baseOpacity * dimFactor);
    }
  }

  private applyFisheyeTaxonomyOpacityDimming(topMesh: THREE.Mesh | null): void {
    this.topFisheyeMesh = topMesh;
    this.refreshTaxonomyOpacityEffects();
  }

  private resetFisheyeTaxonomyOpacityDimming(): void {
    this.refreshTaxonomyOpacityEffects();
  }

  getTopFisheyeTaxonomyIds(): { themeId: string | null; topicId: string | null } | null {
    if (!this.thematicFisheyeEffectsEnabled || !this.fisheyeEnabled || !this.topFisheyeMesh) {
      return null;
    }

    const taxonomyAnchorMesh = this.getTaxonomyAnchorMesh(this.topFisheyeMesh);
    if (!taxonomyAnchorMesh) {
      return null;
    }

    const taxonomy = this.getMeshTaxonomy(taxonomyAnchorMesh);
    const topicId = taxonomy.orderedTopics[0] ?? null;
    if (!topicId) {
      return null;
    }

    return {
      themeId: topicId.split('/')[0] || null,
      topicId,
    };
  }

  /**
   * Highlight photos by taxonomy when hovering a taxonomy label.
   * - sub-theme hover: exact topic 100%, same theme 40%, others 10%
   * - theme hover: same theme 100%, others 10%
   */
  setTaxonomyHoverOpacityFocus(focus: { topicId?: string | null; themeId?: string | null } | null): void {
    if (!focus || (!focus.topicId && !focus.themeId)) {
      this.resetTaxonomyHoverOpacityFocus();
      return;
    }

    const topicId = focus.topicId ?? null;
    const themeId = focus.themeId ?? (topicId ? (topicId.split('/')[0] || null) : null);

    this.taxonomyHoverFocus = { topicId, themeId };
    this.refreshTaxonomyOpacityEffects();
  }

  resetTaxonomyHoverOpacityFocus(): void {
    this.taxonomyHoverFocus = null;
    this.refreshTaxonomyOpacityEffects();
  }

  private isMeshInteractive(mesh: THREE.Mesh): boolean {
    return this.getMeshOpacity(mesh) >= this.INTERACTIVE_OPACITY_THRESHOLD;
  }

  private getFirstInteractiveIntersection(intersections: THREE.Intersection[]): THREE.Intersection | null {
    const hit = intersections.find((intersection) => this.isMeshInteractive(intersection.object as THREE.Mesh));
    return hit ?? null;
  }

  private resetAllFisheyeEffects(): void {
    // Reset all affected meshes to their original positions
    this.fisheyeAffectedMeshes.forEach((mesh) => {
      const photoData = this.meshToPhotoData.get(mesh);
      if (photoData && photoData.currentPosition) {
        // Reset to PhotoData's current position
        mesh.position.set(
          photoData.currentPosition.x,
          photoData.currentPosition.y,
          photoData.currentPosition.z
        );
      } else if (this.meshOriginalStates.has(mesh)) {
        // Fallback to stored original position
        const originalState = this.meshOriginalStates.get(mesh)!;
        mesh.position.copy(originalState.position);
      }
      
      // Reset scale and render order
      mesh.scale.set(1, 1, 1);
      this.restoreBaseRenderOrder(mesh, photoData);
      
      // Restore original rotation (cluster rotation)
      if (mesh.userData['originalRotation'] !== undefined) {
        mesh.rotation.z = mesh.userData['originalRotation'];
        mesh.userData['originalRotation'] = undefined;
      }
    });
    this.fisheyeAffectedMeshes.clear();
    this.topFisheyeMesh = null;
    this.resetFisheyeTaxonomyOpacityDimming();
    this.clearOverlayRenderer();
  }

  private resetInteractionVisualState(): void {
    this.setSvgHoverOverlayHotspot(null);
    this.resetTaxonomyHoverOpacityFocus();

    if (this.fisheyeAffectedMeshes.size > 0 || this.topFisheyeMesh) {
      this.resetAllFisheyeEffects();
    }
  }

  /** Restore the mesh to its non-fisheye render order. */
  private restoreBaseRenderOrder(mesh: THREE.Mesh, photoData?: any): void {
    if (photoData) {
      const metadataRenderOrder = photoData.metadata['renderOrder'] as number | undefined;
      mesh.renderOrder = metadataRenderOrder !== undefined ? metadataRenderOrder : 0;
      return;
    }

    if (this.meshOriginalStates.has(mesh)) {
      mesh.renderOrder = this.meshOriginalStates.get(mesh)!.renderOrder;
      return;
    }

    mesh.renderOrder = 0;
  }

  /**
   * Render the scene, lifting one mesh onto the overlay canvas when something
   * has to sit above the HTML overlays: the focused item (demo tour or
   * assumptions form), or else the top fisheye mesh.
   */
  private renderScene(): void {
    const focusMesh = this.getFocusMesh();
    if (focusMesh) {
      this.renderFocus(focusMesh);
      return;
    }

    const topMesh = this.topFisheyeMesh;
    const shouldOverlayTopMesh = !!(
      this.fisheyeEnabled &&
      topMesh &&
      topMesh.visible &&
      this.fisheyeAffectedMeshes.has(topMesh)
    );

    if (!shouldOverlayTopMesh) {
      this.renderer.render(this.scene, this.camera);
      this.clearOverlayRenderer();
      return;
    }

    this.ensureOverlayRenderer();
    if (!this.overlayRenderer || !topMesh) {
      this.renderer.render(this.scene, this.camera);
      return;
    }

    const previousTopVisibility = topMesh.visible;
    topMesh.visible = false;
    this.renderer.render(this.scene, this.camera);
    topMesh.visible = previousTopVisibility;

    const children = this.root.children;
    const previousVisibility = children.map(child => child.visible);
    for (let i = 0; i < children.length; i++) {
      children[i].visible = children[i] === topMesh;
    }

    this.overlayRenderer.clear();
    this.overlayRenderer.render(this.scene, this.camera);

    for (let i = 0; i < children.length; i++) {
      children[i].visible = previousVisibility[i];
    }
  }

  /**
   * Focus rendering. Every other item goes to the main canvas, which CSS
   * dims (see {@link setFocusDimming}); the focused item goes to the overlay
   * canvas, sharp and in front of everything. The map background – the
   * strings – is drawn on the overlay too, so it stays sharp and keeps running
   * over the faded items.
   */
  private renderFocus(focusMesh: THREE.Mesh): void {
    this.ensureOverlayRenderer();
    if (!this.overlayRenderer) {
      // No overlay canvas: the raised renderOrder still keeps the item in front
      this.renderer.render(this.scene, this.camera);
      return;
    }

    const background = this.svgBackgroundPlane;
    const backgroundWasVisible = background?.visible ?? false;

    // Main canvas: everything but the focused item and the background
    focusMesh.visible = false;
    if (background) {
      background.visible = false;
    }
    this.renderer.render(this.scene, this.camera);
    focusMesh.visible = true;
    if (background) {
      background.visible = backgroundWasVisible;
    }

    // Overlay canvas: the background and the focused item only
    const children = this.root.children;
    const previousVisibility = children.map(child => child.visible);
    for (let i = 0; i < children.length; i++) {
      children[i].visible = children[i] === focusMesh;
    }

    this.overlayRenderer.clear();
    this.overlayRenderer.render(this.scene, this.camera);

    for (let i = 0; i < children.length; i++) {
      children[i].visible = previousVisibility[i];
    }
  }

  private ensureOverlayRenderer(): void {
    if (this.overlayRenderer || !this.container) return;

    this.overlayRenderer = new THREE.WebGLRenderer({ antialias: false, alpha: true });
    this.overlayRenderer.outputColorSpace = THREE.SRGBColorSpace;
    this.overlayRenderer.setPixelRatio(this.renderer.getPixelRatio());
    this.overlayRenderer.setSize(this.container.clientWidth, this.container.clientHeight);
    this.overlayRenderer.setClearColor(0x000000, 0);

    const overlayCanvas = this.overlayRenderer.domElement;
    overlayCanvas.style.position = 'absolute';
    overlayCanvas.style.top = '0';
    overlayCanvas.style.left = '0';
    overlayCanvas.style.width = '100%';
    overlayCanvas.style.height = '100%';
    overlayCanvas.style.pointerEvents = 'none';
    overlayCanvas.style.touchAction = 'none';
    overlayCanvas.style.zIndex = '60';

    // Append to the host element (parent of .container) so z-index 60 is
    // compared against .container (z-index 10) and the labels overlay
    // (z-index 50) in the same stacking context, not locked inside
    // .container's own stacking context.
    const mountTarget = this.container.parentElement ?? this.container;
    mountTarget.appendChild(overlayCanvas);
  }

  private clearOverlayRenderer(): void {
    if (!this.overlayRenderer) return;
    this.overlayRenderer.clear();
  }

  private disposeOverlayRenderer(): void {
    if (!this.overlayRenderer) return;
    const canvas = this.overlayRenderer.domElement;
    canvas.parentElement?.removeChild(canvas);
    this.overlayRenderer.dispose();
    this.overlayRenderer = null;
  }

  /**
   * Enable or update SVG background
   */
  setSvgBackground(svgElement: SVGSVGElement, options?: { scale?: number; offsetX?: number; offsetY?: number; radius?: number; desiredOpacity?: number; }): void {
    // Remove existing background if present
    if (this.svgBackgroundPlane) {
      this.scene.remove(this.svgBackgroundPlane);
      this.svgBackgroundPlane.geometry.dispose();
      if (this.svgBackgroundPlane.material instanceof THREE.Material) {
        this.svgBackgroundPlane.material.dispose();
      }
      this.svgBackgroundPlane = undefined;
    }
    
    if (this.svgBackgroundTexture) {
      this.svgBackgroundTexture.dispose();
      this.svgBackgroundTexture = undefined;
    }
    
    // Remove existing SVG container from DOM
    if (this.svgContainer) {
      this.svgContainer.remove();
    }
    
    // Set up new background
    this.svgBackgroundOptions = {
      enabled: true,
      svgElement,
      scale: options?.scale ?? 1,
      offsetX: options?.offsetX ?? 0,
      offsetY: options?.offsetY ?? 0,
      radius: options?.radius,
      desiredOpacity: options?.desiredOpacity ?? 1
    } as any;
    
    // Create DOM container for SVG hotspot detection
    this.createSvgDomContainer(svgElement);
    
    this.setupSvgBackground(this.svgBackgroundOptions!);
  }

  /**
   * Clean up drag state (used when drag is cancelled or interrupted)
   */
  private cleanupDragState(): void {
    if (this.isDragging && this.draggedMesh) {
      
      // Re-enable fisheye if it was enabled before dragging
      if (this.wasFisheyeEnabled) {
        this.fisheyeEnabled = true;
      }
      
      // Clear drag state
      this.isDragging = false;
      this.draggedMesh = null;
      this.hoveredMesh = null;
      this.setSvgHoverOverlayHotspot(null);

      // Reset cursor
      this.setCanvasCursor('default');
    }
  }

  private setCanvasCursor(cursor: string): void {
    if (this.container) {
      this.container.style.cursor = cursor;
    }
    if (this.renderer?.domElement) {
      this.renderer.domElement.style.cursor = cursor;
    }
  }

  /**
   * Enable drag functionality for a mesh with callback
   */
  enableDragForMesh(mesh: THREE.Mesh, callback: (position: { x: number; y: number; z: number }) => void) {
    this.dragCallbacks.set(mesh, callback);
    // Remove from hover-only set if it was there
    this.hoverOnlyMeshes.delete(mesh);
  }

  /**
   * Re-enable drag for a mesh that already has a registered callback.
   * More efficient than enableDragForMesh when the callback doesn't need to change.
   */
  restoreDragForMesh(mesh: THREE.Mesh): boolean {
    if (!this.dragCallbacks.has(mesh)) return false;
    this.hoverOnlyMeshes.delete(mesh);
    return true;
  }

  /**
   * Enable hover detection for a mesh without enabling drag functionality
   * This allows cursor feedback and click detection without allowing dragging
   */
  enableHoverForMesh(mesh: THREE.Mesh) {
    this.hoverOnlyMeshes.add(mesh);
  }

  /**
   * Disable drag for a mesh (reverts to hover-only mode).
   * The drag callback is kept so it can be re-enabled without re-registration.
   */
  disableDragForMesh(mesh: THREE.Mesh): void {
    this.hoverOnlyMeshes.add(mesh);
  }

  /**
   * Set the photo ID for a mesh (for hotspot detection)
   */
  setMeshPhotoId(mesh: THREE.Mesh, photoId: string): void {
    this.meshToPhotoId.set(mesh, photoId);
    this.photoIdToMesh.set(photoId, mesh);
  }

  setPermalinkTarget(photoId: string | null): void {
    this.permalinkTargetId = photoId;
  }

  /**
   * Keep a photo on the high-res texture regardless of its on-screen size.
   * Tracked separately from the permalink target so demo mode can claim
   * high-res for the item it is flying to without clobbering it.
   */
  setHighResPriorityId(photoId: string | null): void {
    this.highResPriorityId = photoId;
  }

  /**
   * Bring an item to the front, or let it go: the demo tour's current item,
   * or the item whose assumptions form is open.
   *
   * While set, the item is rendered on the overlay canvas – always in front,
   * never hidden by a neighbour. See {@link renderFocus}. The rest of the
   * canvas is dimmed separately, through {@link setFocusDimming}; clearing
   * the focus lifts the dim as well.
   */
  setFocusPhotoId(photoId: string | null): void {
    if (photoId === this.focusPhotoId) {
      return;
    }

    const previous = this.focusPhotoId ? this.photoIdToMesh.get(this.focusPhotoId) : undefined;
    if (previous) {
      this.restoreBaseRenderOrder(previous, this.meshToPhotoData.get(previous));
    }

    this.focusPhotoId = photoId;

    const mesh = photoId ? this.photoIdToMesh.get(photoId) : undefined;
    if (mesh) {
      // Only matters when there is no overlay canvas to lift the item onto
      mesh.renderOrder = ThreeRendererService.FOCUS_RENDER_ORDER;
    }

    if (!photoId) {
      this.setFocusDimming('off');
    }
    this.isSceneIdle = false; // Repaint even if the camera is at rest
  }

  /**
   * Dim the main canvas – everything but the focused item – or bring it back.
   * A CSS transition eases the change in and out: the demo tour turns on its
   * strong dim once the camera has reached the item, the assumptions form a
   * subtle one as it opens.
   */
  setFocusDimming(level: FocusDimming): void {
    const canvas = this.renderer?.domElement;
    if (!canvas) {
      return;
    }

    const dim = level === 'off' ? null : ThreeRendererService.FOCUS_DIMMING[level];
    if (dim) {
      // Fading out uses the duration of the dim being lifted, kept from when it was applied
      canvas.style.transition = `filter ${dim.seconds}s ease, opacity ${dim.seconds}s ease`;
    }
    canvas.style.filter = dim?.blurPx ? `blur(${dim.blurPx}px)` : '';
    canvas.style.opacity = dim ? String(dim.opacity) : '';
  }

  private getFocusMesh(): THREE.Mesh | null {
    if (!this.focusPhotoId) {
      return null;
    }
    const mesh = this.photoIdToMesh.get(this.focusPhotoId);
    return mesh && mesh.visible ? mesh : null;
  }

  /**
   * On-screen footprint of an item, in container pixels: its top-left corner,
   * its size, and its tilt as CSS `rotate()` reads it (clockwise radians).
   * Null if the item has no mesh yet or the renderer is not ready.
   *
   * Projects the mesh's own corners, so scale, tilt, camera roll and
   * perspective are all accounted for.
   */
  getPhotoScreenFrame(photoId: string): { x: number; y: number; width: number; height: number; rotation: number } | null {
    const mesh = this.photoIdToMesh.get(photoId);
    if (!mesh || !this.camera || !this.container || !this.isInitialized) {
      return null;
    }

    const geometry = mesh.geometry;
    if (!geometry.boundingBox) {
      geometry.computeBoundingBox();
    }
    const box = geometry.boundingBox!;
    const rect = this.container.getBoundingClientRect();

    const project = (x: number, y: number) => {
      const v = new THREE.Vector3(x, y, 0).applyMatrix4(mesh.matrixWorld).project(this.camera);
      return { x: (v.x * 0.5 + 0.5) * rect.width, y: (-v.y * 0.5 + 0.5) * rect.height };
    };
    const topLeft = project(box.min.x, box.max.y);
    const topRight = project(box.max.x, box.max.y);
    const bottomLeft = project(box.min.x, box.min.y);

    return {
      x: topLeft.x,
      y: topLeft.y,
      width: Math.hypot(topRight.x - topLeft.x, topRight.y - topLeft.y),
      height: Math.hypot(bottomLeft.x - topLeft.x, bottomLeft.y - topLeft.y),
      rotation: Math.atan2(topRight.y - topLeft.y, topRight.x - topLeft.x),
    };
  }

  /**
   * Set the current layout strategy for drag integration
   */
  setLayoutStrategy(strategy: any): void {
    this.currentLayoutStrategy = strategy;
  }

  setDragCompleteCallback(callback: (photoId: string, result: {
    position: { x: number; y: number; z: number };
    isOutOfBounds: boolean;
    hotspotData: { [key: string]: string | number } | null;
  }) => Promise<void>): void {
    this.onDragCompleteCallback = callback;
  }

  /**
   * Set the photo click callback
   */
  setPhotoClickCallback(callback: (photoId: string) => void): void {
    this.onPhotoClickCallback = callback;
  }

  /**
   * Set the background click callback
   */
  setBackgroundClickCallback(callback: () => void): void {
    this.onBackgroundClickCallback = callback;
  }

  /**
   * Set layout strategy reference for debug visualization
   */
  setLayoutStrategyReference(strategy: any): void {
    this.layoutStrategyRef = strategy;
  }

  /**
   * Set PhotoData for a mesh (needed for drag callbacks)
   */
  setMeshPhotoData(mesh: THREE.Mesh, photoData: any): void {
    this.meshToPhotoData.set(mesh, photoData);
  }

  /**
   * Find the photo ID for a given mesh
   */
  private findPhotoIdForMesh(mesh: THREE.Mesh): string | null {
    return this.meshToPhotoId.get(mesh) || null;
  }

  /**
   * Check if current layout supports interactive features (drag & drop)
   */
  private isInteractiveLayout(): boolean {
    return this.svgBackgroundOptions?.enabled || false;
  }

  /**
   * Create DOM container for SVG hotspot detection
   */
  private createSvgDomContainer(svgElement: SVGSVGElement): void {
    if (!this.container) {
      return;
    }

    // Create a container div for the SVG
    this.svgContainer = document.createElement('div');
    this.svgContainer.style.position = 'absolute';
    this.svgContainer.style.top = '0';
    this.svgContainer.style.left = '0';
    this.svgContainer.style.width = '100%';
    this.svgContainer.style.height = '100%';
    this.svgContainer.style.pointerEvents = 'none'; // Don't interfere with Three.js interactions
    this.svgContainer.style.zIndex = '1'; // Behind Three.js canvas but above background
    this.svgContainer.style.opacity = '0'; // Invisible but still queryable

    // Clone the SVG element and add it to the container
    const svgClone = svgElement.cloneNode(true) as SVGSVGElement;
    svgClone.style.width = '100%';
    svgClone.style.height = '100%';
    svgClone.style.position = 'absolute';
    
    this.svgContainer.appendChild(svgClone);
    this.container.appendChild(this.svgContainer);

    // Best-effort overlay used during hotspot hover/drag to show only the active hotspot area.
    void this.createSvgHoverOverlay();
  }

  private getSvgDimensions(svg: SVGSVGElement): { width: number; height: number } {
    const parsedWidth = parseInt(svg.getAttribute('width') || '', 10);
    const parsedHeight = parseInt(svg.getAttribute('height') || '', 10);
    return {
      width: (Number.isFinite(parsedWidth) && parsedWidth > 0) ? parsedWidth : (this.container?.clientWidth ?? 0),
      height: (Number.isFinite(parsedHeight) && parsedHeight > 0) ? parsedHeight : (this.container?.clientHeight ?? 0),
    };
  }

  private async createSvgHoverOverlay(): Promise<void> {
    if (!this.container || !this.scene) {
      return;
    }

    this.disposeSvgHoverOverlay();

    try {
      const response = await fetch('/showcase-bg-hover.svg');
      if (!response.ok) {
        return;
      }

      const svgText = await response.text();
      const parser = new DOMParser();
      const svgDoc = parser.parseFromString(svgText, 'image/svg+xml');
      const overlaySvg = svgDoc.documentElement as unknown as SVGSVGElement;

      // Start with all hotspot groups hidden; we reveal only the currently hovered one.
      const groups = overlaySvg.querySelectorAll('[id^="s-"]');
      groups.forEach((groupNode) => {
        const group = groupNode as SVGElement;
        group.style.visibility = 'hidden';
        this.svgHoverOverlayGroups.set(group.id, group);
      });

      this.svgHoverOverlayElement = overlaySvg;

      // Build a canvas texture at a reduced resolution (the overlay is translucent and
      // doesn't need the same fidelity as the base background).
      const { width: svgWidth, height: svgHeight } = this.getSvgDimensions(overlaySvg);

      const overlayRes = ThreeRendererService.SVG_HOVER_OVERLAY_RESOLUTION;
      const canvas = document.createElement('canvas');
      canvas.width = overlayRes;
      canvas.height = overlayRes;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        return;
      }

      this.svgHoverOverlayCanvas = canvas;
      this.svgHoverOverlayContext = ctx;

      this.svgHoverOverlayTexture = new THREE.CanvasTexture(canvas);
      this.svgHoverOverlayTexture.colorSpace = THREE.SRGBColorSpace;
      this.svgHoverOverlayTexture.needsUpdate = true;

      const backgroundRadius = this.svgBackgroundOptions?.radius || 20000;
      const geometry = new THREE.PlaneGeometry(backgroundRadius * 2, backgroundRadius * 2);
      const material = new THREE.MeshBasicMaterial({
        map: this.svgHoverOverlayTexture,
        transparent: true,
        opacity: 0,
        depthWrite: false
      });

      this.svgHoverOverlayPlane = new THREE.Mesh(geometry, material);
      this.svgHoverOverlayPlane.position.set(0, 0, -0.95);
      this.svgHoverOverlayPlane.renderOrder = -999;

      if (this.svgBackgroundOptions?.offsetX) this.svgHoverOverlayPlane.position.x += this.svgBackgroundOptions.offsetX;
      if (this.svgBackgroundOptions?.offsetY) this.svgHoverOverlayPlane.position.y += this.svgBackgroundOptions.offsetY;
      if (this.svgBackgroundOptions?.scale) this.svgHoverOverlayPlane.scale.setScalar(this.svgBackgroundOptions.scale);

      this.scene.add(this.svgHoverOverlayPlane);

      // Initial render (all groups hidden) — cache it so the first hide is instant.
      const dpiScaleX = overlayRes / svgWidth;
      const dpiScaleY = overlayRes / svgHeight;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(dpiScaleX, 0, 0, dpiScaleY, 0, 0);
      this.svgHoverOverlayCachedImages.set(null, ctx.getImageData(0, 0, canvas.width, canvas.height));
      this.svgHoverOverlayTexture.needsUpdate = true;
    } catch {
      // Overlay is optional; keep normal behavior if loading fails.
    }
  }

  private disposeSvgHoverOverlay(): void {
    if (this.svgHoverOverlayPlane) {
      this.scene.remove(this.svgHoverOverlayPlane);
      this.svgHoverOverlayPlane.geometry.dispose();
      if (this.svgHoverOverlayPlane.material instanceof THREE.Material) {
        this.svgHoverOverlayPlane.material.dispose();
      }
      this.svgHoverOverlayPlane = undefined;
    }

    if (this.svgHoverOverlayTexture) {
      this.svgHoverOverlayTexture.dispose();
      this.svgHoverOverlayTexture = undefined;
    }

    this.svgHoverOverlayCanvas = null;
    this.svgHoverOverlayContext = null;
    this.svgHoverOverlayElement = null;
    this.svgHoverOverlayGroups.clear();
    this.activeHoverGroupId = null;
    this.hoverOverlayRenderToken++;
    this.svgHoverOverlayCachedImages.clear();
    if (this.svgHoverOverlayPendingImage) {
      this.svgHoverOverlayPendingImage.onload = null;
      this.svgHoverOverlayPendingImage.onerror = null;
      this.svgHoverOverlayPendingImage = null;
    }
  }

  private async renderSvgHoverOverlayTexture(groupId: string | null): Promise<void> {
    if (!this.svgHoverOverlayElement || !this.svgHoverOverlayCanvas || !this.svgHoverOverlayContext || !this.svgHoverOverlayTexture) {
      return;
    }

    // Fast path: use cached ImageData if this group has been rendered before.
    const cached = this.svgHoverOverlayCachedImages.get(groupId);
    if (cached) {
      this.svgHoverOverlayContext.putImageData(cached, 0, 0);
      this.svgHoverOverlayTexture.needsUpdate = true;
      return;
    }

    // Guard: if the component was destroyed before we reach the async section, bail out.
    if (!this.container) {
      return;
    }

    // Cancel any previous in-flight image decode so we don't queue stale work.
    if (this.svgHoverOverlayPendingImage) {
      this.svgHoverOverlayPendingImage.onload = null;
      this.svgHoverOverlayPendingImage.onerror = null;
      this.svgHoverOverlayPendingImage = null;
    }

    const renderToken = ++this.hoverOverlayRenderToken;
    const svgString = new XMLSerializer().serializeToString(this.svgHoverOverlayElement);
    const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();
    this.svgHoverOverlayPendingImage = img;

    try {
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = (error) => reject(error);
        img.src = url;
      });

      // Drop stale renders (a newer call has already taken over).
      if (renderToken !== this.hoverOverlayRenderToken) {
        return;
      }

      // Guard against component being destroyed while the image was loading.
      if (!this.container || !this.svgHoverOverlayCanvas || !this.svgHoverOverlayContext || !this.svgHoverOverlayTexture) {
        return;
      }

      const { width: svgWidth, height: svgHeight } = this.getSvgDimensions(this.svgHoverOverlayElement);
      const dpiScaleX = this.svgHoverOverlayCanvas.width / svgWidth;
      const dpiScaleY = this.svgHoverOverlayCanvas.height / svgHeight;

      this.svgHoverOverlayContext.setTransform(1, 0, 0, 1, 0, 0);
      this.svgHoverOverlayContext.clearRect(0, 0, this.svgHoverOverlayCanvas.width, this.svgHoverOverlayCanvas.height);
      this.svgHoverOverlayContext.setTransform(dpiScaleX, 0, 0, dpiScaleY, 0, 0);
      this.svgHoverOverlayContext.drawImage(img, 0, 0, svgWidth, svgHeight);

      // Cache the result: subsequent hovers on the same group are instant.
      this.svgHoverOverlayContext.setTransform(1, 0, 0, 1, 0, 0);
      this.svgHoverOverlayCachedImages.set(
        groupId,
        this.svgHoverOverlayContext.getImageData(0, 0, this.svgHoverOverlayCanvas.width, this.svgHoverOverlayCanvas.height)
      );

      this.svgHoverOverlayTexture.needsUpdate = true;
    } catch {
      // Ignore overlay rendering errors and keep default behavior.
    } finally {
      URL.revokeObjectURL(url);
      // Only clear the pending reference if it's still the Image we created for this render.
      if (this.svgHoverOverlayPendingImage === img) {
        this.svgHoverOverlayPendingImage = null;
      }
    }
  }

  private setSvgHoverOverlayHotspot(groupId: string | null): void {
    if (!this.svgHoverOverlayElement || !this.svgHoverOverlayPlane) {
      return;
    }

    const material = this.svgHoverOverlayPlane.material as THREE.MeshBasicMaterial;

    if (groupId === this.activeHoverGroupId) {
      return;
    }

    if (!groupId) {
      if (this.activeHoverGroupId) {
        const previous = this.svgHoverOverlayGroups.get(this.activeHoverGroupId);
        if (previous) {
          previous.style.visibility = 'hidden';
        }
      }
      this.activeHoverGroupId = null;
      material.opacity = 0;
      material.needsUpdate = true;
      void this.renderSvgHoverOverlayTexture(null);
      return;
    }

    const next = this.svgHoverOverlayGroups.get(groupId);
    if (!next) {
      this.setSvgHoverOverlayHotspot(null);
      return;
    }

    if (this.activeHoverGroupId && this.activeHoverGroupId !== groupId) {
      const previous = this.svgHoverOverlayGroups.get(this.activeHoverGroupId);
      if (previous) {
        previous.style.visibility = 'hidden';
      }
    }

    next.style.visibility = 'visible';
    this.activeHoverGroupId = groupId;
    material.opacity = 1;
    material.needsUpdate = true;
    void this.renderSvgHoverOverlayTexture(groupId);
  }

  private animateMaterialOpacity(material: THREE.Material, targetOpacity: number, durationMs = 600): void {
    const startOpacity = (material as any).opacity ?? 1;
    const start = performance.now();
    const animate = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = t * (2 - t); // easeOutQuad
      (material as any).opacity = startOpacity + (targetOpacity - startOpacity) * eased;
      material.needsUpdate = true;
      if (t < 1) {
        requestAnimationFrame(animate);
      }
    };
    requestAnimationFrame(animate);
  }


  /**
   * Calculate preview rotation when hovering over a hotspot zone
   */
  private calculatePreviewRotation(photoData: PhotoData, hotspotData: { [key: string]: string | number }): number {
    const plausibility = hotspotData['plausibility'] as number | undefined;
    const favorableFuture = hotspotData['favorable_future'] as string | undefined;
    
    if (plausibility === undefined || !favorableFuture) {
      return this.draggedMesh?.userData['previewOriginalRotation'] || 0;
    }
    
    const normalizedPlaus = plausibility / 100;
    const magnitude = (1 - normalizedPlaus) * 32;
    const favorableLower = favorableFuture.toLowerCase().trim();
    const isFavor = favorableLower === 'favor' || favorableLower === 'favorable'
      || favorableLower === 'prefer' || favorableLower === 'preferred';
    
    const degrees = isFavor ? magnitude : -magnitude;
    return THREE.MathUtils.degToRad(degrees);
  }

  /**
   * Parse hotspot group ID format: s-key1=value1,key2=value2,key3=value3...
   * Returns parsed object with key-value pairs
   */
  private parseHotspotGroupId(groupId: string): { [key: string]: string | number } | null {
    if (!groupId || !groupId.startsWith('s-')) {
      return null;
    }
    
    try {
      const keyValueString = groupId.substring(2); // Remove 's-' prefix
      const pairs = keyValueString.split(',');
      const result: { [key: string]: string | number } = {};
      
      for (const pair of pairs) {
        const [key, value] = pair.split('=');
        if (key && value) {
          const trimmedValue = value.trim();
          // Try to parse as integer first, fallback to string
          const parsedNumber = parseInt(trimmedValue, 10);
          const finalValue = !isNaN(parsedNumber) && parsedNumber.toString() === trimmedValue 
            ? parsedNumber 
            : trimmedValue;
          result[key.trim()] = finalValue;
        }
      }
      
      return Object.keys(result).length > 0 ? result : null;
    } catch (error) {
      console.warn('Failed to parse hotspot group ID:', groupId, error);
      return null;
    }
  }

  /**
   * Find hotspot at mesh position (for live detection during drag)
   * Returns the parsed hotspot data if found, null otherwise
   */
  private findHotspotMatchAtMeshPosition(mesh: THREE.Mesh, photoId: string): {
    groupId: string;
    hotspotData: { [key: string]: string | number };
  } | null {
    const meshCenterWorld = new THREE.Vector3();
    mesh.getWorldPosition(meshCenterWorld);
    return this.findHotspotMatchAtWorldPosition(meshCenterWorld.x, meshCenterWorld.y);
  }

  private findHotspotMatchAtWorldPosition(worldX: number, worldY: number): {
    groupId: string;
    hotspotData: { [key: string]: string | number };
  } | null {
    if (!this.svgContainer) {
      return null;
    }
    
    const svgElement = this.svgContainer.querySelector('svg') as SVGSVGElement | null;
    if (!svgElement) return null;

    // Direct world-to-SVG coordinate transformation
    // The SVG plane in 3D: center at (offsetX, offsetY), size = 2*radius x 2*radius
    const offsetX = this.svgBackgroundOptions?.offsetX || 0;
    const offsetY = this.svgBackgroundOptions?.offsetY || 0;
    const radius = this.svgBackgroundOptions?.radius || 15000;

    // Normalize to [0,1] within the plane (Y flipped: Three.js Y-up, SVG Y-down)
    const normalizedX = (worldX - offsetX + radius) / (2 * radius);
    const normalizedY = (radius - (worldY - offsetY)) / (2 * radius);

    // Convert to SVG viewBox coordinates
    const viewBox = svgElement.viewBox.baseVal;
    if (!viewBox || viewBox.width === 0 || viewBox.height === 0) {
      return null;
    }
    const svgX = viewBox.x + normalizedX * viewBox.width;
    const svgY = viewBox.y + normalizedY * viewBox.height;

    if (!isFinite(svgX) || !isFinite(svgY)) {
      return null;
    }

    return this.findHotspotMatchAtSvgCoordinates(svgElement, svgX, svgY);
  }

  private findHotspotMatchAtSvgCoordinates(svgElement: SVGSVGElement, svgX: number, svgY: number): {
    groupId: string;
    hotspotData: { [key: string]: string | number };
  } | null {
    // Test hotspots
    const hotspots = svgElement.querySelectorAll('[id^="hit"]');
    
    for (const hotspot of hotspots) {
      const svgHotspot = hotspot as SVGGraphicsElement;
      const testPoint = svgElement.createSVGPoint();
      testPoint.x = svgX;
      testPoint.y = svgY;
      
      let isInside = false;
      
      if ('isPointInFill' in hotspot && typeof hotspot.isPointInFill === 'function') {
        try {
          isInside = (hotspot as any).isPointInFill(testPoint);
        } catch (error) {
          const bbox = svgHotspot.getBBox();
          isInside = svgX >= bbox.x && svgX <= bbox.x + bbox.width &&
                    svgY >= bbox.y && svgY <= bbox.y + bbox.height;
        }
      } else {
        const bbox = svgHotspot.getBBox();
        isInside = svgX >= bbox.x && svgX <= bbox.x + bbox.width &&
                  svgY >= bbox.y && svgY <= bbox.y + bbox.height;
      }
      
      if (isInside) {
        const parentGroup = hotspot.parentElement?.closest('g[id^="s-"]')
          || hotspot.parentElement?.closest('g');
        if (parentGroup && parentGroup.id) {
          // Parse the group ID immediately and return parsed data
          const parsedHotspot = this.parseHotspotGroupId(parentGroup.id);
          if (parsedHotspot) {
            return {
              groupId: parentGroup.id,
              hotspotData: parsedHotspot
            };
          }
          // Fallback: return raw ID as single-key object
          return {
            groupId: parentGroup.id,
            hotspotData: { 'hotspot': parentGroup.id }
          };
        }
      }
    }
    
    return null;
  }

  private findHotspotAtMeshPosition(mesh: THREE.Mesh, photoId: string): { [key: string]: string | number } | null {
    const match = this.findHotspotMatchAtMeshPosition(mesh, photoId);
    return match ? match.hotspotData : null;
  }

  /**
   * Check if a position is outside the SVG area (for drag out detection)
   */
  private isPositionOutOfCanvas(position: THREE.Vector3): boolean {
    // In SVG mode, check if position is outside SVG bounds
    if (!this.svgBackgroundOptions?.radius) return false;
    
    const svgOffsetX = this.svgBackgroundOptions.offsetX ?? 0;
    const svgOffsetY = this.svgBackgroundOptions.offsetY ?? 0;
    const radius = this.svgBackgroundOptions.radius;
    
    // Check if position is outside the SVG circle bounds
    const relX = position.x - svgOffsetX;
    const relY = position.y - svgOffsetY;
    const distance = Math.sqrt(relX * relX + relY * relY);
    
    // Consider it "out of canvas" if it's outside the SVG radius
    const isOutside = distance > radius;

    return isOutside;
  }

  /**
   * Disable dragging for all meshes
   */
  disableAllDragging(): void {
    this.dragCallbacks.clear();
    // NOTE: Don't clear meshToPhotoId and photoIdToMesh maps - they're used for
    // other features like filtering and search, not just dragging
    this.isDragging = false;
    this.draggedMesh = null;
  }

  private setupDragAndDrop(): void {
    if (!this.container) {
      console.warn('Container not available for drag setup');
      return;
    }

    const canvas = this.renderer.domElement;

    // Mouse down - start dragging or panning
    canvas.addEventListener('mousedown', (event) => {
      this.updateMousePosition(event);
      this.onMouseDown(event);
    });

    // Mouse move - drag or pan
    canvas.addEventListener('mousemove', (event) => {
      this.updateMousePosition(event);
      this.fisheyePointerActive = true;
      this.onMouseMove(event);
    });

    // Mouse up - stop dragging or panning
    canvas.addEventListener('mouseup', (event) => {
      this.updateMousePosition(event);
      this.onMouseUp();
    });

    // Mouse leave - reset fisheye effect and cleanup drag state
    canvas.addEventListener('mouseleave', () => {
      this.fisheyePointerActive = false;
      // Clean up drag state if dragging when leaving canvas
      if (this.isDragging) {
        this.cleanupDragState();
      }

      this.resetInteractionVisualState();
    });

    canvas.addEventListener('touchcancel', () => {
      this.fisheyePointerActive = false;
      if (this.isDragging) {
        this.cleanupDragState();
      }

      this.isTwoFingerGesture = false;
      this.lastTouchDistance = 0;
      this.resetInteractionVisualState();
      });

    // Mouse wheel - zoom
    canvas.addEventListener('wheel', (event) => {
      this.onMouseWheel(event);
    }, { passive: false });

    // Double-click - zoom in/out
    canvas.addEventListener('dblclick', (event) => {
      this.onDoubleClick(event);
    });

    // Touch events for mobile
    canvas.addEventListener('touchstart', (event) => {
      event.preventDefault(); // Prevent default touch behavior
      this.fisheyePointerActive = true;
      
      if (event.touches.length === 1) {
        // Single touch - could be drag or tap
        this.isTwoFingerGesture = false;
        this.updateMousePositionFromTouch(event.touches[0]);
        const mouseEvent = new MouseEvent('mousedown', {
          clientX: event.touches[0].clientX,
          clientY: event.touches[0].clientY
        });
        this.onMouseDown(mouseEvent);
      } else if (event.touches.length === 2) {
        // Two-finger touch - pan and pinch zoom
        this.isTwoFingerGesture = true;
        
        // Cancel any ongoing single-finger drag
        if (this.isDragging) {
          this.cleanupDragState();
        }
        
        // Calculate initial distance for pinch zoom
        const dx = event.touches[0].clientX - event.touches[1].clientX;
        const dy = event.touches[0].clientY - event.touches[1].clientY;
        this.lastTouchDistance = Math.sqrt(dx * dx + dy * dy);
        this.touchStartDistance = this.lastTouchDistance;
        
        // Store initial pan position (midpoint between fingers)
        this.touchPanStart.x = (event.touches[0].clientX + event.touches[1].clientX) / 2;
        this.touchPanStart.y = (event.touches[0].clientY + event.touches[1].clientY) / 2;
        
        // Disable auto-fit when user starts gesturing
        if (this.cameraMode === 'auto-fit') {
          this.cameraMode = 'user-controlled';
        }
        
        // Disable fisheye during gesture
        this.disableFisheyeForZoom();
      }
    }, { passive: false });

    canvas.addEventListener('touchmove', (event) => {
      event.preventDefault();
      this.fisheyePointerActive = true;
      
      if (event.touches.length === 1 && !this.isTwoFingerGesture) {
        // Single touch - drag
        this.updateMousePositionFromTouch(event.touches[0]);
        const mouseEvent = new MouseEvent('mousemove', {
          clientX: event.touches[0].clientX,
          clientY: event.touches[0].clientY
        });
        this.onMouseMove(mouseEvent);
      } else if (event.touches.length === 2) {
        // Two-finger gesture - pinch zoom and pan
        this.isTwoFingerGesture = true;
        
        // Calculate current distance for pinch zoom
        const dx = event.touches[0].clientX - event.touches[1].clientX;
        const dy = event.touches[0].clientY - event.touches[1].clientY;
        const currentDistance = Math.sqrt(dx * dx + dy * dy);
        
        // Calculate zoom factor from pinch
        if (this.lastTouchDistance > 0) {
          // Invert factor so pinch-out zooms in (distance up -> factor < 1)
          const zoomFactor = this.lastTouchDistance / currentDistance;
          
          // Apply zoom at the midpoint between fingers
          const midX = (event.touches[0].clientX + event.touches[1].clientX) / 2;
          const midY = (event.touches[0].clientY + event.touches[1].clientY) / 2;
          this.zoomAtPoint(zoomFactor, midX, midY);
        }
        
        // Calculate pan from midpoint movement
        const currentMidX = (event.touches[0].clientX + event.touches[1].clientX) / 2;
        const currentMidY = (event.touches[0].clientY + event.touches[1].clientY) / 2;
        const panDeltaX = currentMidX - this.touchPanStart.x;
        const panDeltaY = currentMidY - this.touchPanStart.y;
        
        // Apply pan
        this.panCamera(panDeltaX, panDeltaY);
        
        // Update for next frame
        this.lastTouchDistance = currentDistance;
        this.touchPanStart.x = currentMidX;
        this.touchPanStart.y = currentMidY;
      }
    }, { passive: false });

    canvas.addEventListener('touchend', (event) => {
      this.fisheyePointerActive = event.touches.length > 0;
      if (event.touches.length === 0) {
        // All fingers lifted
        if (this.isTwoFingerGesture) {
          // Re-enable fisheye after two-finger gesture
          this.reEnableFisheyeAfterZoom();
        }
        this.isTwoFingerGesture = false;
        this.lastTouchDistance = 0;
        this.resetAllFisheyeEffects();
        this.onMouseUp();
      } else if (event.touches.length === 1) {
        // One finger remaining - reset to single touch mode
        this.isTwoFingerGesture = false;
        this.lastTouchDistance = 0;
      }
    });

    // Keyboard controls
    fromEvent<KeyboardEvent>(window, 'keydown').pipe(
      takeUntil(this.destroy$)
    ).subscribe((event) => this.onKeyDown(event));

    // Window-level mouseup as fallback (handles release outside canvas)
    fromEvent(window, 'mouseup').pipe(
      takeUntil(this.destroy$)
    ).subscribe(() => {
      if (this.isDragging) {
        this.cleanupDragState();
      }
    });

    // Window-level touchend as fallback (handles release outside canvas)
    fromEvent(window, 'touchend').pipe(
      takeUntil(this.destroy$)
    ).subscribe(() => {
      this.fisheyePointerActive = false;
      if (this.isDragging) {
        this.cleanupDragState();
      }
      this.resetAllFisheyeEffects();
    });

    fromEvent(window, 'blur').pipe(
      takeUntil(this.destroy$)
    ).subscribe(() => {
      this.fisheyePointerActive = false;
      if (this.isDragging) {
        this.cleanupDragState();
      }

      this.resetInteractionVisualState();
    });
  }

  private updateMousePosition(event: MouseEvent): void {
    if (!this.container) return;
    
    this.hasUserInteracted = true; // User has moved mouse
    this.fisheyePointerActive = true;
    const rect = this.container.getBoundingClientRect();
    this.mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    this.lastClientX = event.clientX;
    this.lastClientY = event.clientY;
  }

  private updateMousePositionFromTouch(touch: Touch): void {
    if (!this.container) return;
    
    this.hasUserInteracted = true; // User has touched screen
    this.fisheyePointerActive = true;
    const rect = this.container.getBoundingClientRect();
    this.mouse.x = ((touch.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -((touch.clientY - rect.top) / rect.height) * 2 + 1;
    this.lastClientX = touch.clientX;
    this.lastClientY = touch.clientY;
  }

  private onMouseDown(event: MouseEvent): void {
    // Store mouse down position for click detection
    this.mouseDownPosition.set(event.clientX, event.clientY);
    
    this.raycaster.setFromCamera(this.mouse, this.camera);
    const intersects = this.raycaster.intersectObjects(this.root.children, false);
    const firstInteractiveIntersection = this.getFirstInteractiveIntersection(intersects);

    if (firstInteractiveIntersection) {
      const intersectedMesh = firstInteractiveIntersection.object as THREE.Mesh;
      
      // Check if this mesh is draggable (has drag callback AND not marked as hover-only)
      const canDrag = !this.focusLock && this.dragCallbacks.has(intersectedMesh) && !this.hoverOnlyMeshes.has(intersectedMesh);
      if (canDrag) {
        this.isDragging = true;
        this.draggedMesh = intersectedMesh;
        
        // Store fisheye state and temporarily disable while dragging
        this.wasFisheyeEnabled = this.fisheyeEnabled;
        if (this.fisheyeEnabled) {
          this.fisheyeEnabled = false;
          // Reset any fisheye effects
          this.resetAllFisheyeEffects();
        }
        
        // Set up drag plane parallel to camera
        const cameraDirection = new THREE.Vector3();
        this.camera.getWorldDirection(cameraDirection);
        this.dragPlane.setFromNormalAndCoplanarPoint(cameraDirection, intersectedMesh.position);
        
        // Calculate offset from mesh center to intersection point
        const intersection = new THREE.Vector3();
        this.raycaster.ray.intersectPlane(this.dragPlane, intersection);
        this.dragOffset.copy(intersection).sub(intersectedMesh.position);
        
        // Change cursor to indicate dragging
        this.setCanvasCursor('grabbing');
        
        // Call layout strategy drag start if available
        if (this.currentLayoutStrategy && this.currentLayoutStrategy.onPhotoDragStart) {
          const photoData = this.meshToPhotoData.get(intersectedMesh);
          if (photoData) {
            const startPosition = {
              x: intersectedMesh.position.x,
              y: intersectedMesh.position.y,
              z: intersectedMesh.position.z
            };

            this.currentLayoutStrategy.onPhotoDragStart(photoData, startPosition);
          }
        }
        return; // Don't start panning if dragging a photo
      }
    }

    // Start panning if not dragging a photo and user controls are enabled
    if (this.userControlEnabled && !this.focusLock) {
      if (this.cameraMode === 'auto-fit') this.cameraMode = 'user-controlled';
      this.isPanning = true;
      this.panStartMouse.set(event.clientX, event.clientY);
      this.panStartCameraPos.set(this.targetCamX, this.targetCamY, this.targetCamZ);
      this.setCanvasCursor('grabbing');
    }
  }

  private onMouseMove(event: MouseEvent): void {
    // If fisheye was paused for an animation, resume on the first pointer move afterward
    if (!this.fisheyeAnimationLock && this.fisheyeResumeOnPointer) {
      this.fisheyeResumeOnPointer = false;
      if (this.fisheyeEnabledSignal) {
        this.fisheyeEnabled = true;
      }
    }

    if (this.isDragging && this.draggedMesh) {
      this.raycaster.setFromCamera(this.mouse, this.camera);
      
      const intersection = new THREE.Vector3();
      if (this.raycaster.ray.intersectPlane(this.dragPlane, intersection)) {
        // Update mesh position
        const newPosition = intersection.sub(this.dragOffset);
        this.draggedMesh.position.copy(newPosition);
        
        // Check for hotspot collision during drag and apply rotation preview
        const photoId = this.findPhotoIdForMesh(this.draggedMesh);
        if (photoId) {
          const matchedHotspot = this.findHotspotMatchAtMeshPosition(this.draggedMesh, photoId);
          if (matchedHotspot && this.draggedMesh) {
            const photoData = this.meshToPhotoData.get(this.draggedMesh);
            if (photoData) {
              if (this.draggedMesh.userData['previewOriginalRotation'] === undefined) {
                this.draggedMesh.userData['previewOriginalRotation'] = this.draggedMesh.rotation.z;
              }
              this.draggedMesh.rotation.z = this.calculatePreviewRotation(photoData, matchedHotspot.hotspotData);
            }
            this.setSvgHoverOverlayHotspot(matchedHotspot.groupId);
          } else if (this.draggedMesh?.userData['previewOriginalRotation'] !== undefined) {
            this.draggedMesh.rotation.z = this.draggedMesh.userData['previewOriginalRotation'];
            this.setSvgHoverOverlayHotspot(null);
          }
        }
        
        // Call drag callback if registered
        const callback = this.dragCallbacks.get(this.draggedMesh);
        if (callback) {
          callback({
            x: newPosition.x,
            y: newPosition.y,
            z: newPosition.z
          });
        }
        
        // Call layout strategy drag move if available
        if (this.currentLayoutStrategy && this.currentLayoutStrategy.onPhotoDragMove) {
          const photoData = this.meshToPhotoData.get(this.draggedMesh);
          if (photoData) {
            const movePosition = {
              x: newPosition.x,
              y: newPosition.y,
              z: newPosition.z
            };
            this.currentLayoutStrategy.onPhotoDragMove(photoData, movePosition);
          }
        }
      }
    } else if (this.isPanning) {
      // Handle camera panning
      const deltaX = event.clientX - this.panStartMouse.x;
      const deltaY = event.clientY - this.panStartMouse.y;
      this.panCamera(deltaX, deltaY);
      this.panStartMouse.set(event.clientX, event.clientY);
    } else if (this.focusLock) {
      // Nothing on the map responds to clicks while the view is held on an item
      if (this.hoveredMesh) {
        this.hoveredMesh = null;
        this.hoveredItemSignal.set(false);
      }
      this.setSvgHoverOverlayHotspot(null);
      this.setCanvasCursor('default');
    } else {
      // Check for hover effects
      this.raycaster.setFromCamera(this.mouse, this.camera);
      const intersects = this.raycaster.intersectObjects(this.root.children, false);
      const firstInteractiveIntersection = this.getFirstInteractiveIntersection(intersects);
      let didSetPointerCursor = false;
      
      if (firstInteractiveIntersection) {
        const mesh = firstInteractiveIntersection.object as THREE.Mesh;
        const isDraggable = this.dragCallbacks.has(mesh) && !this.hoverOnlyMeshes.has(mesh);
        const isHoverOnly = this.hoverOnlyMeshes.has(mesh);
        
        if (isDraggable || isHoverOnly) {
          // Set cursor based on whether the mesh is draggable or just hoverable
          this.setCanvasCursor(isDraggable ? 'grab' : 'pointer');
          didSetPointerCursor = true;
          
          if (this.hoveredMesh !== mesh) {
            this.hoveredMesh = mesh;
            this.hoveredItemSignal.set(true);
          }
        }
      } else {
        if (this.hoveredMesh) {
          this.hoveredMesh = null;
          this.hoveredItemSignal.set(false);
        }
      }

      // Hotspot hover follows cursor position, even when not hovering or dragging an item.
      if (this.isInteractiveLayout()) {
        const cursorWorld = this.screenToWorld(this.mouse.x, this.mouse.y, 0);
        const hoverHotspot = this.findHotspotMatchAtWorldPosition(cursorWorld.x, cursorWorld.y);
        this.setSvgHoverOverlayHotspot(hoverHotspot?.groupId ?? null);

        if (!didSetPointerCursor && hoverHotspot) {
          this.setCanvasCursor('pointer');
        } else if (!didSetPointerCursor) {
          this.setCanvasCursor('default');
        }
      } else {
        this.setSvgHoverOverlayHotspot(null);
      }

      // Apply fisheye effect during normal mouse movement
      this.applyFisheyeEffect();
    }
  }

  private onMouseUp(): void {
    // Calculate mouse movement since mousedown (with null checks)
    const mouseMovement = (this.lastClientX !== null && this.lastClientY !== null) ? Math.sqrt(
      (this.lastClientX - this.mouseDownPosition.x) * (this.lastClientX - this.mouseDownPosition.x) +
      (this.lastClientY - this.mouseDownPosition.y) * (this.lastClientY - this.mouseDownPosition.y)
    ) : this.FALLBACK_MOUSE_MOVEMENT; // Fallback if coordinates unavailable
    const isClick = mouseMovement < this.clickThreshold;
    
    if (this.isDragging && this.draggedMesh) {
      const draggedMesh = this.draggedMesh; // Store reference before clearing
      
      // Clear preview rotation data
      if (draggedMesh.userData['previewOriginalRotation'] !== undefined) {
        delete draggedMesh.userData['previewOriginalRotation'];
      }
      
      this.isDragging = false;
      
      // If this was a click (no actual dragging), treat it as a photo click
      if (isClick) {
        const photoId = this.findPhotoIdForMesh(draggedMesh);
        if (photoId && this.onPhotoClickCallback) {
          
          // Re-enable fisheye if it was enabled before dragging
          if (this.wasFisheyeEnabled) {
            this.fisheyeEnabled = true;
          }
          
          this.onPhotoClickCallback(photoId);
          return; // Exit early, don't process drag logic
        }
      }
      
      // Call layout strategy drag end if available
      if (this.currentLayoutStrategy && this.currentLayoutStrategy.onPhotoDragEnd) {
        const photoData = this.meshToPhotoData.get(draggedMesh);
        if (photoData) {
          const endPosition = {
            x: draggedMesh.position.x,
            y: draggedMesh.position.y,
            z: draggedMesh.position.z
          };

          this.currentLayoutStrategy.onPhotoDragEnd(photoData, endPosition);
        }
      }

      // Persist position and hotspot data in a single callback
      if (this.isInteractiveLayout() && this.onDragCompleteCallback) {
        const photoId = this.findPhotoIdForMesh(draggedMesh);
        if (photoId) {
          const position = { x: draggedMesh.position.x, y: draggedMesh.position.y, z: draggedMesh.position.z };
          const isOutOfBounds = this.isPositionOutOfCanvas(draggedMesh.position);

          if (isOutOfBounds) {
            draggedMesh.rotation.z = 0;
          }

          const hotspotData = isOutOfBounds ? null : this.findHotspotAtMeshPosition(draggedMesh, photoId);

          this.onDragCompleteCallback(photoId, { position, isOutOfBounds, hotspotData }).catch(error => {
            console.error('[DRAG] Error in drag complete callback:', error);
          });
        }
      }
      
      this.draggedMesh = null;
      this.hoveredMesh = null;
      this.hoveredItemSignal.set(false);
      this.setSvgHoverOverlayHotspot(null);
      this.setCanvasCursor('default');
      
      // Re-enable fisheye if it was enabled before dragging
      if (this.wasFisheyeEnabled) {
        this.fisheyeEnabled = true;
      }
    } else {
      if (this.isPanning) {
        this.isPanning = false;
        this.setCanvasCursor('default');
      }
      if (isClick) {
        // Handle click events (not drag)
        this.raycaster.setFromCamera(this.mouse, this.camera);
        const intersects = this.raycaster.intersectObjects(this.root.children, false);
        const firstInteractiveIntersection = this.getFirstInteractiveIntersection(intersects);

        if (firstInteractiveIntersection) {
          const mesh = firstInteractiveIntersection.object as THREE.Mesh;
          const photoId = this.findPhotoIdForMesh(mesh);

          if (photoId && this.onPhotoClickCallback) {
            this.onPhotoClickCallback(photoId);
          } else if (!photoId && this.onBackgroundClickCallback) {
            this.onBackgroundClickCallback();
          }
        } else if (this.onBackgroundClickCallback) {
          this.onBackgroundClickCallback();
        }
      }
    }
  }

  private onMouseWheel(event: WheelEvent): void {
    if (!this.userControlEnabled) return;

    event.preventDefault();

    // Disable auto-fit when user starts zooming
    if (this.cameraMode === 'auto-fit') {
      this.cameraMode = 'user-controlled';
    }

    // Disable fisheye immediately on zoom
    this.disableFisheyeForZoom();

    // Detect trackpad vs mouse wheel using deltaMode
    // deltaMode 0 = pixels (trackpad), 1 = lines (mouse wheel), 2 = pages
    const isTrackpad = event.deltaMode === 0;
    
    // Soften trackpad zoom significantly
    const baseDelta = event.deltaY;
    const adjustedDelta = isTrackpad ? baseDelta * 0.01 : baseDelta;
    
    // Calculate zoom factor based on adjusted delta (150% larger step than before)
    const zoomStep = 1.125; // 12.5% step vs previous 5%
    const zoomFactor = adjustedDelta > 0 ? zoomStep : 1 / zoomStep;

    // Zoom at the cursor position
    this.zoomAtPoint(zoomFactor, event.clientX, event.clientY);

    // Re-enable fisheye now that zoom is complete
    this.reEnableFisheyeAfterZoom();
  }

  private async onDoubleClick(event: MouseEvent): Promise<void> {
    if (!this.userControlEnabled) return;

    event.preventDefault();

    // Disable auto-fit when user starts zooming
    if (this.cameraMode === 'auto-fit') {
      this.cameraMode = 'user-controlled';
    }

    // Disable fisheye immediately on zoom
    this.disableFisheyeForZoom();

    // Shift+double-click zooms out, normal double-click zooms in (faster step)
    const zoomFactor = event.shiftKey ? 2.2 : 0.45;

    // Zoom at the cursor position with smooth animation
    await this.animatedZoomAtPoint(zoomFactor, event.clientX, event.clientY, 0.4);

    // Re-enable fisheye now that zoom animation is queued
    this.reEnableFisheyeAfterZoom();
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (!this.userControlEnabled) return;

    // Ignore keyboard shortcuts when user is typing in an input field
    const target = event.target as HTMLElement;
    if (target && (
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable
    )) {
      return;
    }

    const panSpeed = 50; // pixels per key press

    switch (event.key) {
      case 'ArrowUp':
        event.preventDefault();
        if (this.cameraMode === 'auto-fit') this.cameraMode = 'user-controlled';
        this.panCamera(0, panSpeed);
        break;
      case 'ArrowDown':
        event.preventDefault();
        if (this.cameraMode === 'auto-fit') this.cameraMode = 'user-controlled';
        this.panCamera(0, -panSpeed);
        break;
      case 'ArrowLeft':
        event.preventDefault();
        if (this.cameraMode === 'auto-fit') this.cameraMode = 'user-controlled';
        this.panCamera(panSpeed, 0);
        break;
      case 'ArrowRight':
        event.preventDefault();
        if (this.cameraMode === 'auto-fit') this.cameraMode = 'user-controlled';
        this.panCamera(-panSpeed, 0);
        break;
      case '+':
      case '=':
        event.preventDefault();
        if (this.cameraMode === 'auto-fit') this.cameraMode = 'user-controlled';
        // Zoom in at center of screen
        const centerX = this.container!.clientWidth / 2;
        const centerY = this.container!.clientHeight / 2;
        this.zoomAtPoint(0.9, centerX, centerY);
        break;
      case '-':
      case '_':
        event.preventDefault();
        if (this.cameraMode === 'auto-fit') this.cameraMode = 'user-controlled';
        // Zoom out at center of screen
        const centerX2 = this.container!.clientWidth / 2;
        const centerY2 = this.container!.clientHeight / 2;
        this.zoomAtPoint(1.1, centerX2, centerY2);
        break;
      case 'r':
      case 'R':
        event.preventDefault();
        this.resetCameraView(true);
        break;
    }
  }

  /**
   * Remove SVG background with fade-out animation
   */
  removeSvgBackground(): void {
    if (this.svgBackgroundPlane) {
      const material = this.svgBackgroundPlane.material as any;
      const startOpacity = material.opacity ?? 1;
      const start = performance.now();
      const durationMs = 400;
      
      const animate = (now: number) => {
        const t = Math.min(1, (now - start) / durationMs);
        const eased = 1 - (t * (2 - t)); // easeOutQuad reverse (1 to 0)
        material.opacity = startOpacity * eased;
        material.needsUpdate = true;
        
        if (t < 1) {
          requestAnimationFrame(animate);
        } else {
          // Animation complete, now remove from scene
          this.scene.remove(this.svgBackgroundPlane!);
          this.svgBackgroundPlane!.geometry.dispose();
          if (this.svgBackgroundPlane!.material instanceof THREE.Material) {
            this.svgBackgroundPlane!.material.dispose();
          }
          this.svgBackgroundPlane = undefined;
        }
      };
      
      requestAnimationFrame(animate);
    }
    
    if (this.svgBackgroundTexture) {
      this.svgBackgroundTexture.dispose();
      this.svgBackgroundTexture = undefined;
    }
    
    // Remove SVG container from DOM
    if (this.svgContainer) {
      this.svgContainer.remove();
      this.svgContainer = null;
    }

    this.disposeSvgHoverOverlay();
    
    this.svgBackgroundOptions = undefined;
  }

  /**
   * Set opacity for a specific photo
   */
  setPhotoOpacity(photoId: string, opacity: number): void {
    const mesh = this.photoIdToMesh.get(photoId);
    if (!mesh) return;
    
    if (mesh.material && 'opacity' in mesh.material) {
      (mesh.material as any).opacity = opacity;
      // Ensure transparency is enabled for opacity < 1
      (mesh.material as any).transparent = true;
      (mesh.material as any).needsUpdate = true;
    }
  }

  /**
   * Set z-index (renderOrder) for a specific photo
   */
  setPhotoZIndex(photoId: string, zIndex: number): void {
    const mesh = this.photoIdToMesh.get(photoId);
    if (!mesh) return;
    
    mesh.renderOrder = zIndex;
  }

  // Cleanup
  dispose(): void {
    if (!this.isInitialized) return;

    this.destroy$.next();
    this.destroy$.complete();
    this.destroy$ = new Subject<void>();
    
    // Clear textures
    this.textureCache.forEach(texture => texture.dispose());
    this.textureCache.clear();
    this.loadingTextures.clear();
    
    // Clear high-res textures
    this.highResTextureCache.forEach(texture => texture.dispose());
    this.highResTextureCache.clear();
    this.loadingHighResTextures.clear();

    // Clear SVG background
    this.removeSvgBackground();

    // Remove renderer canvas from the DOM to avoid duplicate attachments on re-init
    if (this.renderer && this.container?.contains(this.renderer.domElement)) {
      this.container.removeChild(this.renderer.domElement);
    }
    this.disposeOverlayRenderer();

    // Clear drag callbacks
    this.dragCallbacks.clear();
    this.isDragging = false;
    this.draggedMesh = null;
    this.hoveredMesh = null;
    this.hoveredItemSignal.set(false);

    // Dispose Three.js objects
    this.renderer?.dispose();
    this.scene?.clear();
    this.meshToUrl.clear();
    this.meshToEnhancedUrl.clear();
    this.highResActive.clear();
    
    this.rafRunning = false;
    this.isInitialized = false;
    this.container = null;
  }

  // Private methods
  private async initializeThreeJS(): Promise<void> {
    // Renderer - optimize pixel ratio for mobile
    const pixelRatio = this.platformService.isMobile 
      ? Math.min(1.5, window.devicePixelRatio || 1) // Lower pixel ratio on mobile for better performance
      : Math.min(2, window.devicePixelRatio || 1);
    
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(this.container!.clientWidth, this.container!.clientHeight);
    
    // Query WebGL max texture size to prevent crashes on iOS Safari
    const gl = this.renderer.getContext();
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    
    // Add WebGL error logging to catch issues without crashing
    const canvas = this.renderer.domElement;
    canvas.addEventListener('webglcontextlost', (event) => {
      console.error('[THREE_RENDERER] WebGL context lost:', event);
      event.preventDefault();
    }, false);

    // Ensure canvas allows JavaScript to handle all touch events
    this.renderer.domElement.style.touchAction = 'none';
    this.renderer.domElement.style.position = 'relative';
    this.renderer.domElement.style.zIndex = '10';
    
    this.container!.appendChild(this.renderer.domElement);

    // Set up drag and drop after canvas is in DOM
    this.setupDragAndDrop();

    // Scene & camera
    this.scene = new THREE.Scene();
    this.scene.background = null;

    // Set up SVG background if enabled
    if (this.svgBackgroundOptions?.enabled) {
      this.setupSvgBackground(this.svgBackgroundOptions);
    }

    const aspect = this.container!.clientWidth / this.container!.clientHeight;
    this.camera = new THREE.PerspectiveCamera(this.FOV_DEG, aspect, 0.1, 100000);

    // Initialize camera position
    this.targetCamZ = this.computeFitZWithMargin(
      { minX: -this.PHOTO_W, maxX: this.PHOTO_W, minY: -this.PHOTO_H, maxY: this.PHOTO_H },
      THREE.MathUtils.degToRad(this.camera.fov),
      this.container!.clientWidth / this.container!.clientHeight,
      this.CAM_MARGIN
    );
    this.zSpawn = this.targetCamZ / 2;
    this.camera.position.set(0, 0, this.targetCamZ);
    this.camera.lookAt(0, 0, 0);

    // Root group for photos
    this.root = new THREE.Group();
    this.scene.add(this.root);

    // Lighting
    this.scene.add(new THREE.AmbientLight(0xffffff, 1.0));

    // Texture loader
    this.texLoader = new THREE.TextureLoader();
    this.texLoader.setCrossOrigin('anonymous');

    // Event listeners
    fromEvent(window, 'resize').pipe(
      takeUntil(this.destroy$)
    ).subscribe(() => this.onResize());

    // Start render loop
    this.clock = new THREE.Clock();
    this.startRenderLoop();
  }

  private startRenderLoop(): void {
    if (this.rafRunning) return;
    
    this.rafRunning = true;
    const loop = () => {
      if (!this.rafRunning) return;

      const dt = this.clock.getDelta();
      this.fisheyeLastDeltaTime = dt;

      // Update tweens
      this.activeTweens = this.activeTweens.filter((fn) => !fn(dt));

      // Camera damping for X, Y, Z
      this.clampCameraToBounds();

      const oldCamX = this.camera.position.x;
      const oldCamY = this.camera.position.y;
      const oldCamZ = this.camera.position.z;

      this.camera.position.x = this.damp(
        this.camera.position.x,
        this.targetCamX,
        this.CAM_DAMP,
        dt
      );
      this.camera.position.y = this.damp(
        this.camera.position.y,
        this.targetCamY,
        this.CAM_DAMP,
        dt
      );
      this.camera.position.z = this.damp(
        this.camera.position.z, 
        this.targetCamZ, 
        this.CAM_DAMP, 
        dt
      );
      // Rolling the camera by +θ makes an item tilted by +θ read as upright
      this.camera.up.set(-Math.sin(this.camRoll), Math.cos(this.camRoll), 0);
      this.camera.lookAt(this.targetCamX, this.targetCamY, 0);

      // Check if scene is idle (camera stopped moving and no active tweens)
      const cameraMoved = Math.abs(this.camera.position.x - oldCamX) > this.IDLE_THRESHOLD ||
                          Math.abs(this.camera.position.y - oldCamY) > this.IDLE_THRESHOLD ||
                          Math.abs(this.camera.position.z - oldCamZ) > this.IDLE_THRESHOLD;
      
      const hasActivity = cameraMoved || this.activeTweens.length > 0 || this.isDragging || this.isPanning;
      
      // Update frustum for culling only when camera moves or periodically
      this.idleCheckInterval += dt;
      if (hasActivity || this.idleCheckInterval >= this.IDLE_CHECK_INTERVAL) {
        this.updateFrustum();
        this.applyFrustumCulling();
        this.idleCheckInterval = 0;
        this.isSceneIdle = false;
      } else if (!this.isSceneIdle) {
        // Scene just became idle, do one final render
        this.isSceneIdle = true;
      }

      let fisheyeUpdated = false;
      let fisheyeReset = false;

      // Apply fisheye only while pointer interaction is active, and never while
      // the view is held on an item: it would resize the item being described
      if (this.fisheyeEnabled && this.fisheyePointerActive && !this.focusLock) {
        this.applyFisheyeEffect();
        fisheyeUpdated = true;
      } else if (this.fisheyeAffectedMeshes.size > 0 || this.topFisheyeMesh) {
        this.resetAllFisheyeEffects();
        fisheyeReset = true;
      }

      // Performance monitoring
      this.frameCount++;
      const now = performance.now();
      if (this.performanceMonitoring && now - this.lastFpsUpdate >= 1000) {
        this.currentFps = this.frameCount;
        const skippedPercent = ((this.skippedFrames / this.frameCount) * 100).toFixed(1);
        this.frameCount = 0;
        this.renderCount = 0;
        this.skippedFrames = 0;
        this.lastFpsUpdate = now;
      }

      const shouldRenderFrame = !this.isSceneIdle || fisheyeUpdated || fisheyeReset;

      // Render only when camera/tweens/interaction changed anything this frame.
      if (shouldRenderFrame) {
        this.renderScene();
        if (this.performanceMonitoring) this.renderCount++;
      } else {
        if (this.performanceMonitoring) this.skippedFrames++;
      }

      // Run LOD checks - reduce frequency on mobile devices
      this.lodAccumTime += dt;
      const isMobile = this.platformService.isMobile;
      // On mobile: skip LOD when no hover (mobile has no hover state)
      // On desktop: more frequent when hovering
      const lodInterval = isMobile ? 0.5 : (this.hoveredMesh ? 0.05 : 0.2);
      if (this.lodAccumTime >= lodInterval) {
        this.lodAccumTime = 0;
        this.runLodPass();
      }

      // Notify frame callbacks only when a frame was effectively updated.
      if (shouldRenderFrame && this.frameCallbacks.size > 0) {
        this.frameCallbacks.forEach(cb => cb());
      }

      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  private onResize = (): void => {
    if (!this.container || !this.isInitialized) return;

    const w = this.container.clientWidth;
    const h = this.container.clientHeight;

    this.renderer.setSize(w, h);
    this.overlayRenderer?.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();

    // Recompute zoom limits for new aspect ratio
    this.recomputeZoomLimits();

    // A locked view keeps its item centred in the (resized) free area
    if (this.focusLock) {
      void this.zoomLocked(this.targetCamZ, 0);
      return;
    }

    // If auto-fit, re-center and re-zoom
    if (this.cameraMode === 'auto-fit') {
      this.targetCamX = (this.bounds.minX + this.bounds.maxX) * 0.5;
      this.targetCamY = (this.bounds.minY + this.bounds.maxY) * 0.5;
      this.targetCamZ = this.computedMaxCamZ;
    }
  };

  private async loadTexture(url: string): Promise<THREE.Texture> {
    // Check cache first
    if (this.textureCache.has(url)) {
      return this.textureCache.get(url)!;
    }

    // Check if already loading
    if (this.loadingTextures.has(url)) {
      return this.loadingTextures.get(url)!;
    }

    // Start loading with image downscaling
    const loadPromise = this.loadAndDownscaleImage(url).then(texture => {
      try {
        this.configureTexture(texture);
        this.textureCache.set(url, texture);
        this.loadingTextures.delete(url);
        return texture;
      } catch (error) {
        console.error('[THREE_RENDERER] Error configuring texture:', url, error);
        this.loadingTextures.delete(url);
        texture.dispose();
        throw error;
      }
    }).catch(error => {
      console.error('[THREE_RENDERER] Failed to load texture:', url, error);
      this.loadingTextures.delete(url);
      throw error;
    });

    this.loadingTextures.set(url, loadPromise);
    return loadPromise;
  }

  /**
   * Load high-resolution texture without downscaling for showcase mode
   */
  async loadHighResTexture(url: string): Promise<THREE.Texture> {
    // Check high-res cache first
    if (this.highResTextureCache.has(url)) {
      return this.highResTextureCache.get(url)!;
    }

    // Check if already loading high-res
    if (this.loadingHighResTextures.has(url)) {
      return this.loadingHighResTextures.get(url)!;
    }

    // Start loading without downscaling
    const loadPromise = this.loadFullResolutionImage(url).then(texture => {
      try {
        this.configureTexture(texture);
        this.highResTextureCache.set(url, texture);
        this.loadingHighResTextures.delete(url);
        return texture;
      } catch (error) {
        console.error('[THREE_RENDERER] Error configuring high-res texture:', url, error);
        this.loadingHighResTextures.delete(url);
        texture.dispose();
        throw error;
      }
    }).catch(error => {
      console.error('[THREE_RENDERER] Failed to load high-res texture:', url, error);
      this.loadingHighResTextures.delete(url);
      throw error;
    });

    this.loadingHighResTextures.set(url, loadPromise);
    return loadPromise;
  }

  /**
   * Load full resolution image without downscaling for showcase mode
   */
  private async loadFullResolutionImage(url: string): Promise<THREE.Texture> {
    return new Promise<THREE.Texture>((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous'; // Enable CORS
      
      img.onload = () => {
        try {
          const { width: originalWidth, height: originalHeight } = img;
          
          // Validate image dimensions
          if (!originalWidth || !originalHeight || originalWidth <= 0 || originalHeight <= 0) {
            reject(new Error(`Invalid image dimensions: ${originalWidth}x${originalHeight}`));
            return;
          }
          
          // Always downscale to max texture size on mobile for iOS Safari compatibility
          // iOS Safari has strict WebGL memory limits and texture handling
          if (originalWidth > this.maxTextureSize || originalHeight > this.maxTextureSize || this.platformService.isMobile) {
            const mobileSafeMax = Math.min(this.maxTextureSize, 1024); // Aggressive cap for iOS Safari stability
            const targetSize = this.platformService.isMobile 
              ? mobileSafeMax
              : this.maxTextureSize;
            
            console.warn(`[THREE_RENDERER] Processing image for high-res: ${originalWidth}x${originalHeight}, target max: ${targetSize}`);
            
            // Calculate new dimensions maintaining aspect ratio
            const aspectRatio = originalWidth / originalHeight;
            let newWidth: number;
            let newHeight: number;
            
            if (originalWidth > originalHeight) {
              newWidth = Math.min(targetSize, originalWidth);
              newHeight = newWidth / aspectRatio;
            } else {
              newHeight = Math.min(targetSize, originalHeight);
              newWidth = newHeight * aspectRatio;
            }
            
            // Ensure dimensions are valid integers
            newWidth = Math.max(1, Math.floor(newWidth));
            newHeight = Math.max(1, Math.floor(newHeight));
            
            // Double-check against max texture size
            if (newWidth > this.maxTextureSize || newHeight > this.maxTextureSize) {
              reject(new Error(`Calculated dimensions exceed max texture size: ${newWidth}x${newHeight}`));
              return;
            }
            
            // Create canvas for downscaling
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d', { 
              willReadFrequently: false,
              alpha: true 
            });
            
            if (!ctx) {
              reject(new Error('Could not get 2D context from canvas'));
              return;
            }
            
            canvas.width = newWidth;
            canvas.height = newHeight;
            
            // Clear canvas first
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            
            // Draw downscaled image with error handling
            try {
              ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            } catch (drawError) {
              reject(new Error(`Failed to draw image to canvas: ${drawError}`));
              return;
            }
            
            // Verify canvas has valid data before creating texture
            try {
              const imageData = ctx.getImageData(0, 0, 1, 1); // Test read
              if (!imageData || !imageData.data || imageData.data.length === 0) {
                reject(new Error('Canvas has no valid image data'));
                return;
              }
            } catch (dataError) {
              reject(new Error(`Cannot read canvas data: ${dataError}`));
              return;
            }
            
            // Create texture from canvas
            const texture = new THREE.CanvasTexture(canvas);
            this.configureTexture(texture);
            resolve(texture);
            return;
          }
          
          // Create texture directly from image if within limits (desktop only)
          const texture = new THREE.Texture(img);
          this.configureTexture(texture);

          resolve(texture);
          
        } catch (error) {
          reject(error);
        }
      };
      
      img.onerror = () => {
        reject(new Error(`Failed to load full-res image: ${url}`));
      };
      
      img.src = url;
    });
  }

  private configureTexture(texture: THREE.Texture | null | undefined): void {
    if (!texture) return;

    const img: any = texture.image;
    const width = img?.width ?? img?.naturalWidth ?? 0;
    const height = img?.height ?? img?.naturalHeight ?? 0;
    const isPOT = width > 0 && height > 0 && this.isPowerOfTwo(width) && this.isPowerOfTwo(height);
    const isMobile = this.platformService.isMobile;

    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.magFilter = THREE.LinearFilter;
    texture.anisotropy = isMobile ? 1 : this.ANISO;
    texture.generateMipmaps = isMobile ? false : isPOT;
    texture.minFilter = isMobile ? THREE.LinearFilter : (isPOT ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter);
    texture.needsUpdate = true;
  }

  private isPowerOfTwo(value: number): boolean {
    return (value & (value - 1)) === 0 && value !== 0;
  }

  /**
   * Load and downscale image to maximum dimension for performance optimization
   */
  private async loadAndDownscaleImage(url: string): Promise<THREE.Texture> {
    const MAX_DIMENSION = this.platformService.isMobile 
      ? PHOTO_CONSTANTS.MAX_TEXTURE_DIMENSION_MOBILE 
      : PHOTO_CONSTANTS.MAX_TEXTURE_DIMENSION;
    
    return new Promise<THREE.Texture>((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous'; // Enable CORS
      
      img.onload = () => {
        try {
          const { width: originalWidth, height: originalHeight } = img;
          
          // Validate image dimensions
          if (!originalWidth || !originalHeight || originalWidth <= 0 || originalHeight <= 0) {
            reject(new Error(`Invalid image dimensions: ${originalWidth}x${originalHeight}`));
            return;
          }
          
          // Check if downscaling is needed
          if (originalWidth <= MAX_DIMENSION && originalHeight <= MAX_DIMENSION) {
            // No downscaling needed but validate against max texture size
            if (originalWidth > this.maxTextureSize || originalHeight > this.maxTextureSize) {
              reject(new Error(`Image too large even for no-downscale path: ${originalWidth}x${originalHeight}`));
              return;
            }
            
            // Create texture directly from image
            const texture = new THREE.Texture(img);
            this.configureTexture(texture);
            resolve(texture);
            return;
          }
          
          // Calculate new dimensions maintaining aspect ratio
          const aspectRatio = originalWidth / originalHeight;
          let newWidth: number;
          let newHeight: number;
          
          if (originalWidth > originalHeight) {
            newWidth = Math.min(MAX_DIMENSION, originalWidth);
            newHeight = newWidth / aspectRatio;
          } else {
            newHeight = Math.min(MAX_DIMENSION, originalHeight);
            newWidth = newHeight * aspectRatio;
          }
          
          // Ensure dimensions are valid integers
          newWidth = Math.max(1, Math.floor(newWidth));
          newHeight = Math.max(1, Math.floor(newHeight));
          
          // Validate against WebGL max texture size
          if (newWidth > this.maxTextureSize || newHeight > this.maxTextureSize) {
            reject(new Error(`Calculated dimensions exceed max texture size: ${newWidth}x${newHeight}`));
            return;
          }
          
          // Create canvas for downscaling
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d', { 
            willReadFrequently: false,
            alpha: true 
          });
          
          if (!ctx) {
            reject(new Error('Could not get 2D context from canvas'));
            return;
          }
          
          canvas.width = newWidth;
          canvas.height = newHeight;
          
          // Clear canvas first
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          
          // Draw downscaled image with error handling
          try {
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          } catch (drawError) {
            reject(new Error(`Failed to draw image to canvas: ${drawError}`));
            return;
          }
          
          // Create texture from canvas
          const texture = new THREE.CanvasTexture(canvas);
          this.configureTexture(texture);
          
          resolve(texture);
          
        } catch (error) {
          reject(error);
        }
      };
      
      img.onerror = () => {
        reject(new Error(`Failed to load image: ${url}`));
      };
      
      img.src = url;
    });
  }

  private setupSvgBackground(svgOptions: NonNullable<ThreeRendererOptions['svgBackground']>): void {
    if (!svgOptions.svgElement) {
      console.warn('❌ No SVG element provided to setupSvgBackground');
      return;
    }

    // Convert SVG to canvas for texture
    const svgString = new XMLSerializer().serializeToString(svgOptions.svgElement);
    
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    
    // Set canvas size based on SVG dimensions or container
    // Use SVG width/height attributes since getBoundingClientRect() returns 0 for non-DOM elements
    const { width: svgWidth, height: svgHeight } = this.getSvgDimensions(svgOptions.svgElement);
    
    // Render at high resolution
    const targetResolution = ThreeRendererService.SVG_TARGET_RESOLUTION;
    const dpiScaleX = targetResolution / svgWidth;
    const dpiScaleY = targetResolution / svgHeight;
    canvas.width = targetResolution;
    canvas.height = targetResolution;
    
    // Create an image from SVG data
    const img = new Image();
    img.onload = () => {
      // Clear canvas and draw SVG at high resolution
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.scale(dpiScaleX, dpiScaleY); // Scale up the drawing context
      ctx.drawImage(img, 0, 0, svgWidth, svgHeight);
      
      // Create texture from canvas
      this.svgBackgroundTexture = new THREE.CanvasTexture(canvas);
      // CanvasTexture defaults to LinearSRGBColorSpace but the canvas holds sRGB data
      // (the browser rasterises SVG in sRGB). Marking it as sRGB tells Three.js not to
      // apply an extra gamma-expand step, which would otherwise wash out the colours.
      this.svgBackgroundTexture.colorSpace = THREE.SRGBColorSpace;
      this.svgBackgroundTexture.needsUpdate = true;
      
      // Create plane geometry sized to match the coordinate system used by photos
      // Use the radius from the layout strategy directly
      const backgroundRadius = svgOptions.radius || 20000;
      const geometry = new THREE.PlaneGeometry(backgroundRadius * 2, backgroundRadius * 2);
      
      // Use desired opacity if set (defaults to 1.0), otherwise use 1.0
      const desiredOpacity = (svgOptions as any).desiredOpacity ?? 1.0;
      
      const material = new THREE.MeshBasicMaterial({
        map: this.svgBackgroundTexture,
        transparent: true,
        opacity: 0,
        depthWrite: false // Transparent background shouldn't write to depth buffer
      });
      
      this.svgBackgroundPlane = new THREE.Mesh(geometry, material);
      
      // Position the plane far behind the photos at z = -1
      // This ensures it's always behind photos which are at z = 0
      this.svgBackgroundPlane.position.set(0, 0, -1);
      
      // Set renderOrder to ensure background is rendered first (lower values render first)
      this.svgBackgroundPlane.renderOrder = -1000;
      
      // Apply any offset transformations
      if (svgOptions.offsetX) this.svgBackgroundPlane.position.x += svgOptions.offsetX;
      if (svgOptions.offsetY) this.svgBackgroundPlane.position.y += svgOptions.offsetY;
      if (svgOptions.scale) this.svgBackgroundPlane.scale.setScalar(svgOptions.scale);
      
      // Add to scene
      this.scene.add(this.svgBackgroundPlane);
      // Fade in to preserve original SVG element opacities while bringing the plane into view
      this.animateMaterialOpacity(material, desiredOpacity, 650);
    };
    
    img.onerror = (error) => {
      console.error('❌ Failed to load SVG image:', error);
    };
    
    // Convert SVG to data URL
    const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    img.src = url;
  }

  computeFitZWithMargin(
    bounds: SceneBounds,
    fovY: number,
    aspect: number,
    margin: number
  ): number {
    // Calculate the actual width and height of the bounds
    const boundsWidth = bounds.maxX - bounds.minX;
    const boundsHeight = bounds.maxY - bounds.minY;
    
    // Add margin to both dimensions
    const totalWidth = boundsWidth + 2 * margin;
    const totalHeight = boundsHeight + 2 * margin;
    
    // Calculate camera distance needed to fit the height (vertical FOV constraint)
    const distanceForHeight = (totalHeight * 0.5) / Math.tan(fovY * 0.5);
    
    // Calculate camera distance needed to fit the width (horizontal FOV constraint)
    // Horizontal FOV = 2 * atan(tan(verticalFOV/2) * aspectRatio)
    const horizontalFOV = 2 * Math.atan(Math.tan(fovY * 0.5) * aspect);
    const distanceForWidth = (totalWidth * 0.5) / Math.tan(horizontalFOV * 0.5);
    
    // Use the larger distance to ensure both width and height fit
    // Add 10% safety margin to guarantee all elements are visible
    const requiredDistance = Math.max(distanceForHeight, distanceForWidth);
    const safeDistance = requiredDistance * 1.1;
    
    return safeDistance;
  }

  private clamp01(t: number): number {
    return Math.max(0, Math.min(1, t));
  }

  /**
   * Zoom at the viewport center with smooth animation (used by UI buttons)
   */
  zoomAtCenter(factor: number): Promise<void> {
    if (!this.container) return Promise.resolve();
    if (this.cameraMode === 'auto-fit') this.cameraMode = 'user-controlled';
    this.disableFisheyeForZoom();
    const rect = this.container.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    return this.animatedZoomAtPoint(factor, cx, cy, 0.3).then(() => {
      this.reEnableFisheyeAfterZoom();
    });
  }

  /**
   * Focus camera on a specific position with zoom
   * @param x World space X coordinate of the target position
   * @param y World space Y coordinate of the target position
   * @param targetZ Camera Z distance (zoom level). Must be between minCamZ (300) and maxCamZ (50000).
   *                Smaller values = more zoomed in. Default is 800.
   */
  focusOnPosition(x: number, y: number, targetZ: number = 800): void {
    this.cameraMode = 'user-controlled';

    // Set target camera position
    this.targetCamX = x;
    this.targetCamY = y;
    this.targetCamZ = THREE.MathUtils.clamp(targetZ, this.computedMinCamZ, this.computedMaxCamZ);
  }

      /**
       * Smoothly focus the camera on a position over the given duration.
   * Monitors zoom level and disables fisheye once it passes the full extent threshold.
   */
  focusOnPositionAnimated(x: number, y: number, targetZ: number = 800, durationSec: number = 1): Promise<void> {
    const generation = ++this.camMoveTweenId;

    return new Promise((resolve) => {
      this.cameraMode = 'user-controlled';

      const startX = this.targetCamX;
      const startY = this.targetCamY;
      const startZ = this.targetCamZ;

      const clampedZ = THREE.MathUtils.clamp(targetZ, this.computedMinCamZ, this.computedMaxCamZ);

      // If duration is tiny, snap immediately
      if (durationSec <= 0.01) {
        this.targetCamX = x;
        this.targetCamY = y;
        this.targetCamZ = clampedZ;
        resolve();
        return;
      }

      // Calculate the point where fisheye becomes ineffective (zoomed in significantly)
      // Use 70% progress through the zoom as the threshold for disabling fisheye
      const fisheyeDisableThreshold = 0.7;
      let fisheyeDisabled = false;

      const tweenFn = this.makeTween(durationSec, (progress: number) => {
        const eased = this.easeOutCubic(progress);
        this.targetCamX = this.lerp(startX, x, eased);
        this.targetCamY = this.lerp(startY, y, eased);
        this.targetCamZ = this.lerp(startZ, clampedZ, eased);

        // Disable fisheye once we pass the threshold during zoom-in
        if (!fisheyeDisabled && progress >= fisheyeDisableThreshold) {
          fisheyeDisabled = true;
          this.disableFisheyeForZoom();
          this.fisheyeAnimationLock = true;
          this.fisheyeResumeOnPointer = this.fisheyeEnabledSignal;
        }

        if (progress >= 1.0) {
          this.targetCamX = x;
          this.targetCamY = y;
          this.targetCamZ = clampedZ;
          // Fisheye stays locked off; will re-enable only on manual zoom out past this level
          this.fisheyeResumeOnPointer = this.fisheyeEnabledSignal;
          resolve();
        }
      });

      this.addTween(this.supersedable(tweenFn, () => generation === this.camMoveTweenId, resolve));
    });
  }

  /**
   * Zoom at a point with smooth animation
   * Maintains cursor position as exact anchor throughout animation
   */
  private animatedZoomAtPoint(factor: number, screenX: number, screenY: number, durationSec: number): Promise<void> {
    if (!this.userControlEnabled) return Promise.resolve();
    if (this.focusLock) {
      return this.zoomLocked(this.targetCamZ * factor, durationSec);
    }
    if (this.cameraMode === 'auto-fit') this.cameraMode = 'user-controlled';

    const startZ = this.targetCamZ;
    const startCamX = this.targetCamX;
    const startCamY = this.targetCamY;

    // Calculate new camera Z
    const targetZ = THREE.MathUtils.clamp(
      startZ * factor,
      this.computedMinCamZ,
      this.computedMaxCamZ
    );

    // Convert screen coordinates to NDC
    const rect = this.container!.getBoundingClientRect();
    const ndcX = ((screenX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((screenY - rect.top) / rect.height) * 2 + 1;

    // Calculate world position at start and target Z
    const beforeZoom = this.projectScreenToWorld(ndcX, ndcY, startCamX, startCamY, startZ);
    const afterZoom = this.projectScreenToWorld(ndcX, ndcY, startCamX, startCamY, targetZ);

    // Pre-compute where the camera needs to be
    const targetCamX = startCamX + (beforeZoom.x - afterZoom.x);
    const targetCamY = startCamY + (beforeZoom.y - afterZoom.y);

    // Animate smoothly
    return this.runTween(this.makeTween(durationSec, (progress) => {
      this.targetCamZ = THREE.MathUtils.lerp(startZ, targetZ, progress);
      this.targetCamX = THREE.MathUtils.lerp(startCamX, targetCamX, progress);
      this.targetCamY = THREE.MathUtils.lerp(startCamY, targetCamY, progress);
    }));
  }

  /**
   * Update frustum for culling calculations
   */
  private updateFrustum(): void {
    this.camera.updateMatrixWorld();
    this.frustumMatrix.multiplyMatrices(
      this.camera.projectionMatrix,
      this.camera.matrixWorldInverse
    );
    this.frustum.setFromProjectionMatrix(this.frustumMatrix);
  }

  /**
   * Apply frustum culling to hide off-screen meshes
   * This significantly improves performance with large numbers of items
   */
  private applyFrustumCulling(): void {
    this.visibleMeshCount = 0;
    this.totalMeshCount = 0;

    for (const child of this.root.children) {
      const mesh = child as THREE.Mesh;
      this.totalMeshCount++;

      // Get the mesh's bounding sphere
      if (!mesh.geometry.boundingSphere) {
        mesh.geometry.computeBoundingSphere();
      }

      if (mesh.geometry.boundingSphere) {
        // Update mesh world matrix if needed
        mesh.updateMatrixWorld();
        
        // Transform bounding sphere to world space
        const worldSphere = mesh.geometry.boundingSphere.clone();
        worldSphere.applyMatrix4(mesh.matrixWorld);

        // Check if the mesh is in the frustum
        const isVisible = this.frustum.intersectsSphere(worldSphere);
        
        // Only update visibility if it changed to avoid unnecessary updates
        if (mesh.visible !== isVisible) {
          mesh.visible = isVisible;
        }

        if (isVisible) {
          this.visibleMeshCount++;
        }
      }
    }

    // Log culling stats every 100 frames for predictable debugging output
    this.cullingLogCounter++;
    if (this.performanceMonitoring && this.cullingLogCounter >= 100) {
      this.cullingLogCounter = 0;
    }
  }

  /**
   * Decide whether to upgrade/downgrade textures based on on-screen size.
   * Only processes visible meshes to improve performance
   */
  private runLodPass(): void {
    if (!this.container) return;
    // Hysteresis thresholds (in pixels) - upgrade immediately on any hover
    const UPGRADE_THRESHOLD = 1; // Upgrade immediately
    const DOWNGRADE_THRESHOLD = 0;

    // Iterate over meshes - only process visible ones
    for (const child of this.root.children) {
      const mesh = child as THREE.Mesh;
      
      // Skip invisible meshes (culled by frustum)
      if (!mesh.visible) continue;
      
      const thumbnailUrl = this.meshToUrl.get(mesh);
      if (!thumbnailUrl) continue;
      const enhancedUrl = this.meshToEnhancedUrl.get(mesh) || thumbnailUrl;

      const isHigh = this.highResActive.has(mesh);

      // Compute projected width for this mesh based on its depth
      const depth = Math.max(0.001, Math.abs(mesh.position.z - this.camera.position.z));
      const fullWorldWidth = this.getVisibleWidthAtDepth(depth) * 2;
      const pxPerWorldUnit = this.container.clientWidth / Math.max(1, fullWorldWidth);
      const photoWidthPx = this.PHOTO_W * pxPerWorldUnit;
      const photoHeightPx = this.PHOTO_H * pxPerWorldUnit;
      const viewportW = this.container.clientWidth || 1;
      const viewportH = this.container.clientHeight || 1;
      const occupiesViewport = photoWidthPx >= viewportW * 0.3 || photoHeightPx >= viewportH * 0.3; // >=30% of viewport

      const photoId = this.findPhotoIdForMesh(mesh);
      const isPermalinkTarget = this.permalinkTargetId !== null && photoId === this.permalinkTargetId;
      const isHighResPriority = this.highResPriorityId !== null && photoId === this.highResPriorityId;
      const eligibleForHighRes = isPermalinkTarget || isHighResPriority || this.fisheyeAffectedMeshes.has(mesh) || occupiesViewport;

      if (!eligibleForHighRes) {
        if (isHigh) {
          this.downgradeToLowResTexture(mesh, thumbnailUrl)
            .then(() => this.highResActive.delete(mesh))
            .catch(() => {/* keep current */});
        }
        continue;
      }

      if (!isHigh && photoWidthPx >= UPGRADE_THRESHOLD) {
        this.upgradeToHighResTexture(mesh, enhancedUrl)
          .then(() => {
            this.highResActive.add(mesh);
          })
          .catch(() => {/* keep low-res */});
      } else if (isHigh && photoWidthPx <= DOWNGRADE_THRESHOLD) {
        this.downgradeToLowResTexture(mesh, thumbnailUrl)
          .then(() => {
            this.highResActive.delete(mesh);
          })
          .catch(() => {/* keep current */});
      }
    }
  }

  /**
   * Update camera field of view (for settings panel)
   */
  updateCameraFov(fov: number): void {
    if (this.camera && (this.camera as any).isPerspectiveCamera) {
      (this.camera as any).fov = fov;
      (this.camera as any).updateProjectionMatrix();
    }
  }

  /**
   * Get current zoom level as a multiplier (e.g., 1.0 = 100% zoom, 2.0 = 200% zoom)
   */
  getCurrentZoomLevel(): number {
    // Zoom is inversely related to camera Z position
    // 1.0 = fully zoomed out (everything visible), >1.0 = zoomed in
    return this.computedMaxCamZ / this.targetCamZ;
  }

  /**
   * Update camera zoom level (for settings panel)
   */
  updateCameraZoom(zoom: number): void {
    if (this.camera) {
      this.camera.zoom = zoom;
      (this.camera as any).updateProjectionMatrix?.();
    }
  }

  /**
   * Set rotation speed multiplier for interactive controls (1 = normal, 2 = double speed)
   */
  setRotationSpeed(speed: number): void {
    // Store the speed value for use in camera rotation calculations
    this.rotationSpeedMultiplier = speed;
  }

  /**
   * Set pan sensitivity multiplier for interactive controls (1 = normal, 2 = twice as sensitive)
   */
  setPanSensitivity(sensitivity: number): void {
    // Store the sensitivity value for use in pan calculations
    this.panSensitivityMultiplier = sensitivity;
  }

  /**
   * Set depth of field effect strength (0-100)
   * 0 = disabled, 100 = maximum blur
   */
  setDepthOfField(strength: number): void {
    // Enable post-processing with DOF
    if (!this.dofPass) {
      // Create DOF pass if not exists (would need THREE.js post-processing)
      this.dofStrength = strength;
      return;
    }
    
    this.dofStrength = strength;
    // Apply DOF effect to the renderer
    if (strength > 0) {
      const focusDistance = 5000; // Focus on center of scene
      const bokehScale = (strength / 100) * 15; // 0 to 15 pixels blur radius
      this.dofPass.uniforms.focalDepth.value = focusDistance;
      this.dofPass.uniforms.bokeh.value = true;
      this.dofPass.uniforms.maxblur.value = bokehScale;
    }
    
  }

  /**
   * Disable depth of field effect
   */
  disableDepthOfField(): void {
    this.dofStrength = 0;
    if (this.dofPass) {
      this.dofPass.uniforms.bokeh.value = false;
    }
  }
}