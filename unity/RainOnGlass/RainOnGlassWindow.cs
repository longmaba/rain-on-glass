// RainOnGlassWindow: optional helper for the "Rain On Glass/Window" shader.
//  * Sets _Aspect (pane width / height) from the mesh and the object's world
//    scale, every frame (or a manual value).
//  * Mouse / touch wipe in Play mode: raycasts this object's own collider,
//    converts the hit to pane units and drives _WipeA, _WipeB and _WipeState.
// Everything goes through a MaterialPropertyBlock, so several windows can share
// one material. See README.md for the conventions.
using UnityEngine;
using UnityEngine.Rendering;
#if ENABLE_INPUT_SYSTEM
using UnityEngine.InputSystem;
#endif

namespace RainOnGlass
{
    [ExecuteAlways]
    [RequireComponent(typeof(Renderer))]
    [DisallowMultipleComponent]
    [AddComponentMenu("Rain On Glass/Rain On Glass Window")]
    public class RainOnGlassWindow : MonoBehaviour
    {
        [Header("Pane")]
        [Tooltip("Compute _Aspect (pane width / height, after the material's UV Rotation) from the mesh and the object's world scale.")]
        public bool autoAspect = true;
        [Tooltip("_Aspect when Auto Aspect is off.")]
        [Min(0.01f)] public float aspect = 1f;

        [Header("Wipe (Play mode)")]
        [Tooltip("Wipe the mist with the mouse (left button) or a touch.")]
        public bool mouseWipe = true;
        [Tooltip("Camera that casts the pointer ray. Empty: Camera.main.")]
        public Camera wipeCamera;
        [Min(0f)] public float maxRayDistance = 1000f;

        /// <summary>The _Aspect value pushed this frame.</summary>
        public float CurrentAspect { get; private set; } = 1f;
        /// <summary>True while the pointer is held down after a press on this window.</summary>
        public bool IsWiping => held;

        static readonly int ID_Aspect = Shader.PropertyToID("_Aspect");
        static readonly int ID_UVRotation = Shader.PropertyToID("_UVRotation");
        static readonly int ID_TimeOverride = Shader.PropertyToID("_TimeOverride");
        static readonly int ID_WipeA = Shader.PropertyToID("_WipeA");
        static readonly int ID_WipeB = Shader.PropertyToID("_WipeB");
        static readonly int ID_WipeState = Shader.PropertyToID("_WipeState");

        Renderer rend;
        MaterialPropertyBlock block;

        // object-space UV frame of the mesh: uv -> position is p0 + (u - uv0.x) dPdu + (v - uv0.y) dPdv
        Mesh frameMesh;
        bool hasFrame;
        Vector3 frameP0, frameDPdu, frameDPdv;
        Vector2 frameUV0;

        // wipe stroke, pane units; releaseTime = shader time at release (0 = never released)
        bool held, wipeWritten;
        Vector2 wipeA, wipeB;
        float releaseTime;

        void OnEnable()
        {
            rend = GetComponent<Renderer>();
            if (block == null) block = new MaterialPropertyBlock();
            RefreshAspect();
            Push();
        }

        void OnDisable()
        {
            held = false;
        }

        void OnValidate()
        {
            aspect = Mathf.Max(aspect, 0.01f);
            if (!isActiveAndEnabled) return;
            rend = GetComponent<Renderer>();
            if (block == null) block = new MaterialPropertyBlock();
            RefreshAspect();
            Push();
        }

        void Update()
        {
            RefreshAspect();
            if (Application.isPlaying && mouseWipe) UpdateWipe();
            Push();
        }

        // ------------------------------------------------------------------ API

        /// <summary>Drive the wipe yourself (pane units; see README). held = finger down;
        /// releaseShaderTime = shader time when it was lifted (> 0), or 0 for "never".</summary>
        public void SetWipe(Vector2 paneA, Vector2 paneB, bool isHeld, float releaseShaderTime)
        {
            wipeA = paneA; wipeB = paneB; held = isHeld; releaseTime = releaseShaderTime;
            wipeWritten = true;
            Push();
        }

        /// <summary>Removes the stroke (no wipe).</summary>
        public void ClearWipe() { SetWipe(Vector2.zero, Vector2.zero, false, 0f); }

        /// <summary>Mesh UV0 -> pane units: the material's UV Rotation, then x * aspect.</summary>
        public Vector2 MeshUVToPane(Vector2 uv)
        {
            Vector2 r = RotateUV(uv, RotationSteps());
            return new Vector2(r.x * CurrentAspect, r.y);
        }

        /// <summary>The time the shader is using now: _TimeOverride if >= 0, else what the
        /// render pipeline puts in _Time.y.</summary>
        public float ShaderTimeNow()
        {
            Material m = rend != null ? rend.sharedMaterial : null;
            if (m != null && m.HasProperty(ID_TimeOverride))
            {
                float o = m.GetFloat(ID_TimeOverride);
                if (o >= 0f) return o;
            }
#if UNITY_EDITOR
            if (!Application.isPlaying) return Time.realtimeSinceStartup;   // (URP's edit-mode clock)
#endif
            // URP sets _Time.y = Time.time; the Built-in pipeline uses the time since the level loaded.
            return GraphicsSettings.currentRenderPipeline != null ? Time.time : Time.timeSinceLevelLoad;
        }

        // UV rotation, identical to RainOnGlass_RotateUV in RainOnGlass.hlsl:
        // 0: uv, 1 (90 deg): (v, 1-u), 2 (180): (1-u, 1-v), 3 (270): (1-v, u)
        public static Vector2 RotateUV(Vector2 uv, int steps)
        {
            switch (steps & 3)
            {
                case 1: return new Vector2(uv.y, 1f - uv.x);
                case 2: return new Vector2(1f - uv.x, 1f - uv.y);
                case 3: return new Vector2(1f - uv.y, uv.x);
                default: return uv;
            }
        }

        // ----------------------------------------------------------- internals

        int RotationSteps()
        {
            Material m = rend != null ? rend.sharedMaterial : null;
            if (m == null || !m.HasProperty(ID_UVRotation)) return 0;
            return ((Mathf.RoundToInt(m.GetFloat(ID_UVRotation) / 90f) % 4) + 4) % 4;
        }

        void RefreshAspect()
        {
            if (rend == null) rend = GetComponent<Renderer>();
            float a = aspect;
            if (autoAspect && TryPaneSize(out float w, out float h))
                a = (RotationSteps() & 1) == 0 ? w / h : h / w;
            CurrentAspect = Mathf.Max(a, 1e-3f);
        }

        // World-space width (along mesh u) and height (along mesh v) of the UV 0..1 square.
        bool TryPaneSize(out float w, out float h)
        {
            w = h = 0f;
            var mf = GetComponent<MeshFilter>();
            Mesh mesh = mf != null ? mf.sharedMesh : null;
            if (mesh == null) return false;
            Vector3 du, dv;
            if (EnsureFrame(mesh)) { du = frameDPdu; dv = frameDPdv; }
            else
            {
                // mesh not readable: assume u runs along x and v along the other non-flat axis
                Vector3 s = mesh.bounds.size;
                du = new Vector3(s.x, 0f, 0f);
                dv = s.z <= s.y ? new Vector3(0f, s.y, 0f) : new Vector3(0f, 0f, s.z);
            }
            w = transform.TransformVector(du).magnitude;
            h = transform.TransformVector(dv).magnitude;
            return w > 1e-8f && h > 1e-8f;
        }

        bool EnsureFrame(Mesh mesh)
        {
            if (mesh == frameMesh) return hasFrame;
            frameMesh = mesh;
            hasFrame = ComputeUVFrame(mesh, out frameP0, out frameUV0, out frameDPdu, out frameDPdv);
            return hasFrame;
        }

        // dP/du and dP/dv from the first non-degenerate triangle (planar meshes with a
        // linear UV layout, like Unity's Quad and Plane).
        static bool ComputeUVFrame(Mesh m, out Vector3 p0, out Vector2 uv0, out Vector3 dPdu, out Vector3 dPdv)
        {
            p0 = dPdu = dPdv = Vector3.zero; uv0 = Vector2.zero;
            if (m == null || !m.isReadable) return false;
            Vector3[] v = m.vertices;
            Vector2[] uv = m.uv;
            if (uv == null || uv.Length != v.Length) return false;
            int[] t = m.triangles;
            for (int i = 0; i + 2 < t.Length; i += 3)
            {
                int a = t[i], b = t[i + 1], c = t[i + 2];
                Vector3 e1 = v[b] - v[a], e2 = v[c] - v[a];
                Vector2 d1 = uv[b] - uv[a], d2 = uv[c] - uv[a];
                float det = d1.x * d2.y - d2.x * d1.y;
                if (Mathf.Abs(det) < 1e-12f) continue;
                dPdu = (e1 * d2.y - e2 * d1.y) / det;
                dPdv = (e2 * d1.x - e1 * d2.x) / det;
                p0 = v[a]; uv0 = uv[a];
                return true;
            }
            return false;
        }

        // Object-space point on the pane -> mesh UV, through the UV frame (for colliders
        // that don't report texture coordinates).
        bool LocalPointToUV(Vector3 local, out Vector2 uv)
        {
            uv = Vector2.zero;
            var mf = GetComponent<MeshFilter>();
            if (mf == null || !EnsureFrame(mf.sharedMesh)) return false;
            Vector3 d = local - frameP0;
            float a = Vector3.Dot(frameDPdu, frameDPdu), b = Vector3.Dot(frameDPdu, frameDPdv), c = Vector3.Dot(frameDPdv, frameDPdv);
            float x = Vector3.Dot(frameDPdu, d), y = Vector3.Dot(frameDPdv, d);
            float det = a * c - b * b;
            if (Mathf.Abs(det) < 1e-20f) return false;
            uv = frameUV0 + new Vector2((c * x - b * y) / det, (a * y - b * x) / det);
            return true;
        }

        bool PanePointUnderPointer(Camera cam, Vector2 screen, out Vector2 pane)
        {
            pane = Vector2.zero;
            var col = GetComponent<Collider>();
            if (col == null || !col.enabled) return false;
            Ray ray = cam.ScreenPointToRay(new Vector3(screen.x, screen.y, 0f));
            if (!col.Raycast(ray, out RaycastHit hit, maxRayDistance)) return false;
            Vector2 uv;
            var mc = col as MeshCollider;
            if (mc != null && !mc.convex && mc.sharedMesh != null && mc.sharedMesh.isReadable) uv = hit.textureCoord;
            else if (!LocalPointToUV(transform.InverseTransformPoint(hit.point), out uv)) return false;
            pane = MeshUVToPane(uv);
            return true;
        }

        void UpdateWipe()
        {
            if (!ReadPointer(out Vector2 pos, out bool isDown, out bool wentDown))
            {
                if (held) Release();
                return;
            }
            Camera cam = wipeCamera != null ? wipeCamera : Camera.main;
            if (wentDown && !held)
            {
                if (cam != null && PanePointUnderPointer(cam, pos, out Vector2 pane))
                {
                    held = true;
                    wipeA = wipeB = pane;
                    wipeWritten = true;
                }
            }
            else if (held && isDown)
            {
                if (cam != null && PanePointUnderPointer(cam, pos, out Vector2 pane)) wipeB = pane;   // off the pane: keep the last point
            }
            else if (held && !isDown) Release();
        }

        void Release()
        {
            held = false;
            releaseTime = Mathf.Max(ShaderTimeNow(), 1e-4f);   // > 0 marks "released"
        }

        static bool ReadPointer(out Vector2 position, out bool isDown, out bool wentDown)
        {
#if ENABLE_INPUT_SYSTEM
            Pointer p = Pointer.current;   // mouse, pen or touch, whichever was used last
            if (p == null) { position = Vector2.zero; isDown = wentDown = false; return false; }
            position = p.position.ReadValue();
            isDown = p.press.isPressed;
            wentDown = p.press.wasPressedThisFrame;
            return true;
#elif ENABLE_LEGACY_INPUT_MANAGER
            position = Input.mousePosition;
            isDown = Input.GetMouseButton(0);
            wentDown = Input.GetMouseButtonDown(0);
            return true;
#else
            position = Vector2.zero; isDown = wentDown = false;
            return false;
#endif
        }

        void Push()
        {
            if (rend == null) return;
            if (block == null) block = new MaterialPropertyBlock();
            rend.GetPropertyBlock(block);
            block.SetFloat(ID_Aspect, CurrentAspect);
            if (wipeWritten || mouseWipe)
            {
                block.SetVector(ID_WipeA, new Vector4(wipeA.x, wipeA.y, 0f, 0f));
                block.SetVector(ID_WipeB, new Vector4(wipeB.x, wipeB.y, 0f, 0f));
                block.SetVector(ID_WipeState, new Vector4(held ? 1f : 0f, releaseTime, 0f, 0f));
            }
            rend.SetPropertyBlock(block);
        }
    }
}
