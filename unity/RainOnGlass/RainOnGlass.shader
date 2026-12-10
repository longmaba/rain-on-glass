// Rain On Glass / Window: photoreal rain on a window at night, on any flat mesh
// (Quad, Plane, ...). Fully procedural; the work is in RainOnGlass.hlsl.
// One unlit, opaque pass with no LightMode tag, so the same file renders in the
// Built-in pipeline and in URP. See README.md.
Shader "Rain On Glass/Window"
{
    Properties
    {
        [Header(Rain)]
        _RainAmount   ("Rain Amount (sliding drops, beads)", Range(0, 2)) = 1
        _DropSize     ("Drop Size", Range(0.6, 1.6)) = 1
        _SlideSpeed   ("Slide Speed", Range(0.3, 3)) = 1
        _TrailBeads   ("Trail Beads", Range(0, 1.3)) = 1

        [Header(Mist)]
        _Fog          ("Fog (mist density)", Range(0, 1)) = 0.85
        _RefogTime    ("Re-fog Time (s)", Range(0.5, 30)) = 7
        _WipeRadius   ("Wipe Radius (pane heights)", Range(0.01, 0.3)) = 0.085

        [Header(City outside)]
        _BokehSize    ("Bokeh Size (defocus)", Range(0.3, 2)) = 1
        _CatsEye      ("Cat's Eye Bokeh", Range(0, 1)) = 0.6
        _Traffic      ("Traffic", Range(0, 1)) = 1
        _Lightning    ("Lightning (0 = never)", Range(0, 2)) = 1

        [Header(Optics)]
        _IOR          ("Water IOR", Range(1.0, 2.0)) = 1.333
        _RefractDist  ("Refraction Distance", Range(0, 6)) = 2
        _Specular     ("Room Lamp Glint", Range(0, 3)) = 1
        _RoomReflect  ("Room Reflection", Range(0, 1)) = 0.25

        [Header(Output)]
        _Exposure     ("Exposure", Range(0, 4)) = 1
        [ToggleUI] _Tonemap ("Tonemap in Shader (off = linear HDR)", Float) = 1
        _Grain        ("Film Grain (needs Tonemap)", Range(0, 1)) = 0
        _Vignette     ("Vignette", Range(0, 1)) = 0

        [Header(Pane)]
        _Aspect       ("Aspect (width / height)", Float) = 1
        [Enum(Deg0,0,Deg90,90,Deg180,180,Deg270,270)] _UVRotation ("UV Rotation", Float) = 0
        _TimeOverride ("Time Override (s, -1 = engine time)", Float) = -1
        [Enum(UnityEngine.Rendering.CullMode)] _Cull ("Cull", Float) = 2

        [Header(Background)]
        [ToggleUI] _UseBackground ("Use Background Texture", Float) = 0
        [NoScaleOffset] _Background ("Background (with mipmaps)", 2D) = "black" {}

        [HideInInspector] _WipeA ("Wipe Press Point (pane units)", Vector) = (0, 0, 0, 0)
        [HideInInspector] _WipeB ("Wipe Current Point (pane units)", Vector) = (0, 0, 0, 0)
        [HideInInspector] _WipeState ("Wipe State (held, release time)", Vector) = (0, 0, 0, 0)
    }

    SubShader
    {
        Tags { "RenderType" = "Opaque" "Queue" = "Geometry" "IgnoreProjector" = "True" "PreviewType" = "Plane" }
        LOD 100

        Pass
        {
            Name "RainOnGlass"
            // No LightMode tag: Built-in draws it as a forward pass, URP as SRPDefaultUnlit.
            Cull [_Cull]
            ZWrite On
            ZTest LEqual

            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #pragma target 3.5
            #pragma multi_compile_instancing

            #include "UnityCG.cginc"
            #include "RainOnGlass.hlsl"

            struct appdata
            {
                float4 vertex : POSITION;
                float2 uv     : TEXCOORD0;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct v2f
            {
                float4 pos : SV_POSITION;
                float2 uv  : TEXCOORD0;
                UNITY_VERTEX_OUTPUT_STEREO
            };

            v2f vert(appdata v)
            {
                v2f o;
                UNITY_SETUP_INSTANCE_ID(v);
                UNITY_INITIALIZE_VERTEX_OUTPUT_STEREO(o);
                o.pos = UnityObjectToClipPos(v.vertex);
                o.uv = v.uv;
                return o;
            }

            float4 frag(v2f i) : SV_Target
            {
                float t = RainOnGlass_Time(_Time.y);   // _TimeOverride if >= 0
                return float4(RainOnGlass_Material(i.uv, t, i.pos.xy), 1.0);
            }
            ENDHLSL
        }
    }
    FallBack Off
}
