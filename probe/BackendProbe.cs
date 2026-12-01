using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;

namespace Odyssey
{
    public static class BackendProbe
    {
        // D3D11 feature level defaults are sufficient for the shared-texture path.
        [DllImport("d3d11.dll")]
        private static extern int D3D11CreateDevice(IntPtr adapter, int driverType, IntPtr software, uint flags,
            IntPtr featureLevels, uint featureLevelCount, uint sdkVersion, out IntPtr device,
            out uint featureLevel, out IntPtr context);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        private static extern IntPtr LoadLibraryW(string path);

        [DllImport("kernel32.dll", CharSet = CharSet.Ansi, ExactSpelling = true)]
        private static extern IntPtr GetProcAddress(IntPtr module, string name);

        [StructLayout(LayoutKind.Sequential)]
        private struct Texture
        {
            public uint Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality;
            public uint Usage, BindFlags, CpuAccess, MiscFlags;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Subresource
        {
            public IntPtr Data;
            public uint RowPitch, SlicePitch;
        }

        [UnmanagedFunctionPointer(CallingConvention.Winapi)]
        private delegate int TextureCreate(IntPtr device, ref Texture desc, IntPtr data, out IntPtr texture);
        [UnmanagedFunctionPointer(CallingConvention.Winapi)]
        private delegate void CopyResource(IntPtr context, IntPtr target, IntPtr source);
        [UnmanagedFunctionPointer(CallingConvention.Winapi)]
        private delegate int MapResource(IntPtr context, IntPtr texture, uint subresource, int type,
            uint flags, out Subresource mapped);
        [UnmanagedFunctionPointer(CallingConvention.Winapi)]
        private delegate void UnmapResource(IntPtr context, IntPtr texture, uint subresource);

        [UnmanagedFunctionPointer(CallingConvention.Cdecl, CharSet = CharSet.Unicode)]
        private delegate int NgxInit(ulong applicationId, string directory, IntPtr device, IntPtr featureInfo, uint version);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int NgxParameters(out IntPtr parameters);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int NgxCreate(IntPtr context, int type, IntPtr parameters, out IntPtr handle);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int NgxEvaluate(IntPtr context, IntPtr handle, IntPtr parameters, IntPtr callback);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int NgxRelease(IntPtr handle);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl, CharSet = CharSet.Ansi)]
        private delegate void SetInt(IntPtr parameters, string key, int value);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl, CharSet = CharSet.Ansi)]
        private delegate void SetFloat(IntPtr parameters, string key, float value);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl, CharSet = CharSet.Ansi)]
        private delegate void SetTexture(IntPtr parameters, string key, IntPtr texture);

        private static T Method<T>(IntPtr instance, int slot) where T : Delegate =>
            Marshal.GetDelegateForFunctionPointer<T>(
                Marshal.ReadIntPtr(Marshal.ReadIntPtr(instance), slot * IntPtr.Size));

        private static T Export<T>(IntPtr module, string name) where T : Delegate
        {
            IntPtr address = GetProcAddress(module, "NVSDK_NGX_D3D11_" + name);
            if (address == IntPtr.Zero) throw new MissingMethodException("NGX D3D11 " + name);
            return Marshal.GetDelegateForFunctionPointer<T>(address);
        }

        private static void CheckNgx(int result, string operation)
        {
            if (result != 1)
                throw new InvalidOperationException(operation + " returned NGX 0x" + result.ToString("X8"));
        }

        private static void CheckD3D(int result, string operation)
        {
            if (result < 0)
                throw new COMException(operation + " returned HRESULT 0x" + result.ToString("X8"), result);
        }

        private static IntPtr MakeTexture(IntPtr device, uint width, uint height, uint format, uint bind,
            float[] pixels = null, uint bytesPerPixel = 0, bool staging = false)
        {
            var desc = new Texture {
                Width = width, Height = height, MipLevels = 1, ArraySize = 1, Format = format, SampleCount = 1,
                BindFlags = bind, Usage = staging ? 3u : 0u, CpuAccess = staging ? 0x20000u : 0u
            };
            IntPtr data = IntPtr.Zero;
            GCHandle pin = default;
            try
            {
                if (pixels != null)
                {
                    pin = GCHandle.Alloc(pixels, GCHandleType.Pinned);
                    var initial = new Subresource { Data = pin.AddrOfPinnedObject(), RowPitch = width * bytesPerPixel };
                    data = Marshal.AllocHGlobal(Marshal.SizeOf<Subresource>());
                    Marshal.StructureToPtr(initial, data, false);
                }
                CheckD3D(Method<TextureCreate>(device, 5)(device, ref desc, data, out IntPtr texture),
                    "CreateTexture2D");
                return texture;
            }
            finally
            {
                if (data != IntPtr.Zero) Marshal.FreeHGlobal(data);
                if (pin.IsAllocated) pin.Free();
            }
        }

        public static void Run(string directory)
        {
            IntPtr proxy = LoadLibraryW(Path.Combine(directory, "dxgi.dll"));
            if (proxy == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Load OptiScaler DXGI");

            bool ngxRedirected = LoadLibraryW(Path.Combine(directory, "_nvngx.dll")) == proxy ||
                LoadLibraryW(Path.Combine(directory, "nvngx.dll")) == proxy;
            Console.WriteLine("Local NGX load redirected to OptiScaler: " + ngxRedirected);

            const int renderWidth = 640, renderHeight = 360, outputWidth = 960, outputHeight = 540;
            IntPtr device = IntPtr.Zero, context = IntPtr.Zero, parameters = IntPtr.Zero, feature = IntPtr.Zero;
            var textures = new IntPtr[5];
            bool initialized = false;
            try
            {
                CheckD3D(D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0, IntPtr.Zero, 0, 7,
                    out device, out uint level, out context), "Create hardware D3D11 device");
                Console.WriteLine("D3D11 hardware feature level 0x" + level.ToString("X"));

                CheckNgx(Export<NgxInit>(proxy, "Init")(0, directory, device, IntPtr.Zero, 0x15), "Initialize NGX");
                initialized = true;
                CheckNgx(Export<NgxParameters>(proxy, "AllocateParameters")(out parameters), "Allocate NGX parameters");
                // MSVC lays out the overloads of NVSDK_NGX_Parameter::Set in reverse declaration order.
                var setUInt = Method<SetInt>(parameters, 4);
                var setInt = Method<SetInt>(parameters, 3);
                var setFloat = Method<SetFloat>(parameters, 6);
                var setTexture = Method<SetTexture>(parameters, 2);
                setUInt(parameters, "Width", renderWidth);
                setUInt(parameters, "Height", renderHeight);
                setUInt(parameters, "OutWidth", outputWidth);
                setUInt(parameters, "OutHeight", outputHeight);
                setInt(parameters, "PerfQualityValue", 2); // Quality
                setInt(parameters, "DLSS.Feature.Create.Flags", 1 | 2 | 64); // HDR, low-res motion, auto-exposure
                CheckNgx(Export<NgxCreate>(proxy, "CreateFeature")(context, 1, parameters, out feature),
                    "Create NGX SuperSampling feature");

                float[] color = new float[renderWidth * renderHeight * 4];
                float[] depth = new float[renderWidth * renderHeight];
                for (int i = 0; i < depth.Length; ++i)
                {
                    color[4 * i] = 0.6f;
                    color[4 * i + 1] = 0.25f;
                    color[4 * i + 2] = 0.1f;
                    color[4 * i + 3] = 1.0f;
                    depth[i] = 0.5f;
                }
                // DXGI formats, ordinary shader inputs and an unordered-access output.
                textures[0] = MakeTexture(device, renderWidth, renderHeight, 2, 8, color, 16);
                textures[1] = MakeTexture(device, renderWidth, renderHeight, 41, 8, depth, 4);
                textures[2] = MakeTexture(device, renderWidth, renderHeight, 16, 8,
                    new float[2 * depth.Length], 8);
                textures[3] = MakeTexture(device, outputWidth, outputHeight, 2, 8 | 128,
                    new float[outputWidth * outputHeight * 4], 16);
                textures[4] = MakeTexture(device, outputWidth, outputHeight, 2, 0, staging: true);

                setTexture(parameters, "Color", textures[0]);
                setTexture(parameters, "Depth", textures[1]);
                setTexture(parameters, "MotionVectors", textures[2]);
                setTexture(parameters, "Output", textures[3]);
                setUInt(parameters, "DLSS.Render.Subrect.Dimensions.Width", renderWidth);
                setUInt(parameters, "DLSS.Render.Subrect.Dimensions.Height", renderHeight);
                setFloat(parameters, "MV.Scale.X", 1);
                setFloat(parameters, "MV.Scale.Y", 1);
                setFloat(parameters, "Jitter.Offset.X", 0);
                setFloat(parameters, "Jitter.Offset.Y", 0);
                setFloat(parameters, "DLSS.Pre.Exposure", 1);
                setFloat(parameters, "DLSS.Exposure.Scale", 1);
                setFloat(parameters, "FrameTimeDeltaInMsec", 16.67f);
                setInt(parameters, "Reset", 1);

                CheckNgx(Export<NgxEvaluate>(proxy, "EvaluateFeature")(context, feature, parameters, IntPtr.Zero),
                    "Evaluate synthetic frame");
                Method<CopyResource>(context, 47)(context, textures[4], textures[3]);
                CheckD3D(Method<MapResource>(context, 14)(context, textures[4], 0, 1, 0, out Subresource mapped),
                    "Map the output texture");
                var result = new float[4];
                try
                {
                    int offset = (int)mapped.RowPitch * (outputHeight / 2) + 16 * (outputWidth / 2);
                    Marshal.Copy(IntPtr.Add(mapped.Data, offset), result, 0, result.Length);
                }
                finally { Method<UnmapResource>(context, 15)(context, textures[4], 0); }
                Console.WriteLine("Output center RGBA: " + string.Join(", ", result));
                if (!float.IsFinite(result[0]) || result[0] < 0.05f || result[0] <= result[1])
                    throw new InvalidOperationException("The expected red-dominant test color was absent from the output.");
                Console.WriteLine("Synthetic frame passed. Inspect OptiScaler.log for the selected FidelityFX provider.");
                if (!ngxRedirected)
                    throw new InvalidOperationException("Backend dispatched, but the simulated NGX load was not redirected.");
            }
            finally
            {
                if (feature != IntPtr.Zero) Export<NgxRelease>(proxy, "ReleaseFeature")(feature);
                if (parameters != IntPtr.Zero) Export<NgxRelease>(proxy, "DestroyParameters")(parameters);
                if (initialized) Export<NgxRelease>(proxy, "Shutdown1")(device);
                foreach (IntPtr texture in textures)
                    if (texture != IntPtr.Zero) Marshal.Release(texture);
                if (context != IntPtr.Zero) Marshal.Release(context);
                if (device != IntPtr.Zero) Marshal.Release(device);
            }
        }
    }
}
