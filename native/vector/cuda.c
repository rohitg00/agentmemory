#include <node_api.h>
#include <stdint.h>
#include <stdlib.h>

// Linux x86_64 and aarch64 expose these stable driver entry points in
// libcuda.so.1. No dependency on a toolkit, nvcc or a particular CUDA runtime.
typedef struct CUctx_st *CUcontext;
typedef struct CUmod_st *CUmodule;
typedef struct CUfunc_st *CUfunction;
typedef unsigned long long CUdeviceptr;
extern int cuInit(unsigned);
extern int cuDeviceGet(int *, int);
extern int cuDevicePrimaryCtxRetain(CUcontext *, int);
extern int cuDevicePrimaryCtxRelease_v2(int);
extern int cuCtxPushCurrent_v2(CUcontext);
extern int cuCtxPopCurrent_v2(CUcontext *);
extern int cuModuleLoadData(CUmodule *, const void *);
extern int cuModuleGetFunction(CUfunction *, CUmodule, const char *);
extern int cuModuleUnload(CUmodule);
extern int cuMemAlloc_v2(CUdeviceptr *, size_t);
extern int cuMemFree_v2(CUdeviceptr);
extern int cuMemcpyHtoD_v2(CUdeviceptr, const void *, size_t);
extern int cuMemcpyDtoH_v2(void *, CUdeviceptr, size_t);
extern int cuLaunchKernel(CUfunction, unsigned, unsigned, unsigned, unsigned, unsigned,
                          unsigned, unsigned, void *, void **, void **);

// One thread per dot product. Widen before multiplication and keep the
// sequential sum so near ties reach the JS heap in exactly the same order.
static const char ptx[] =
    ".version 7.0\n.target sm_75\n.address_size 64\n"
    ".visible .entry dots(.param .u64 matrix, .param .u64 query, .param .u64 output,"
    " .param .u32 width, .param .u32 count) {\n"
    " .reg .pred p; .reg .b32 r<6>; .reg .b64 m,q,o,t;"
    " .reg .f32 x,y; .reg .f64 a,b,sum;\n"
    " mov.u32 r0, %ctaid.x; mov.u32 r1, %ntid.x; mov.u32 r2, %tid.x;"
    " mad.lo.u32 r3,r0,r1,r2; ld.param.u32 r4,[count];"
    " setp.ge.u32 p,r3,r4; @p ret;\n"
    " ld.param.u64 m,[matrix]; ld.param.u64 q,[query]; ld.param.u64 o,[output];"
    " ld.param.u32 r4,[width]; mul.lo.u32 r5,r3,r4;"
    " mul.wide.u32 t,r5,4; add.u64 m,m,t; mov.f64 sum,0d0000000000000000;\n"
    " next: ld.global.f32 x,[m]; ld.global.f32 y,[q];"
    " cvt.f64.f32 a,x; cvt.f64.f32 b,y; mul.rn.f64 a,a,b; add.rn.f64 sum,sum,a;"
    " add.u64 m,m,4; add.u64 q,q,4; sub.u32 r4,r4,1;"
    " setp.ne.u32 p,r4,0; @p bra next;\n"
    " mul.wide.u32 t,r3,8; add.u64 o,o,t; st.global.f64 [o],sum; ret; }\n";

typedef struct {
    int device;
    CUcontext context;
    CUmodule module;
    CUfunction dots;
    CUdeviceptr memory;
    size_t capacity, width, rows;
} Scanner;

static void release(Scanner *s) {
    if (!s->context) return;
    if (!cuCtxPushCurrent_v2(s->context)) {
        CUcontext previous;
        if (s->memory) cuMemFree_v2(s->memory);
        if (s->module) cuModuleUnload(s->module);
        cuCtxPopCurrent_v2(&previous);
    }
    cuDevicePrimaryCtxRelease_v2(s->device);
    *s = (Scanner){ .device = s->device };
}

static void finalize(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    release(data);
    free(data);
}

static bool compute(Scanner *s, const float *q, const float *matrix, double *out,
                    unsigned width, unsigned rows, size_t offset, size_t length) {
    size_t bytes = (size_t)rows * width * sizeof(float);
    size_t needed = bytes + rows * sizeof(double) + width * sizeof(float);
    if (length != bytes && (s->width != width || s->rows != rows)) return false;
    if (!s->context && cuDevicePrimaryCtxRetain(&s->context, s->device)) return false;
    if (cuCtxPushCurrent_v2(s->context)) return false;
    CUcontext previous;
    bool ok = false;
    if (!s->module && (cuModuleLoadData(&s->module, ptx) ||
                       cuModuleGetFunction(&s->dots, s->module, "dots"))) goto done;
    if (s->capacity < needed) {
        if (s->memory && cuMemFree_v2(s->memory)) goto done;
        s->memory = 0;
        if (cuMemAlloc_v2(&s->memory, needed)) goto done;
        s->capacity = needed;
    }
    // Doubles must be aligned even when both width and rows are odd.
    CUdeviceptr output = s->memory, data = output + rows * sizeof(double), query = data + bytes;
    void *args[] = { &data, &query, &output, &width, &rows };
    if (matrix && cuMemcpyHtoD_v2(data + offset, matrix, length)) goto done;
    if (cuMemcpyHtoD_v2(query, q, width * sizeof(float)) ||
        cuLaunchKernel(s->dots, (rows + 63) / 64, 1, 1, 64, 1, 1, 0, NULL, args, NULL) ||
        cuMemcpyDtoH_v2(out, output, rows * sizeof(double))) goto done;
    s->width = width;
    s->rows = rows;
    ok = true;
done:
    return !cuCtxPopCurrent_v2(&previous) && ok;
}

static bool view(napi_env env, napi_value value, napi_typedarray_type expected,
                 size_t *length, void **ptr) {
    napi_typedarray_type type;
    napi_value buffer;
    bool plain;
    return napi_get_typedarray_info(env, value, &type, length, ptr, &buffer, NULL) == napi_ok &&
        type == expected && *ptr && *length &&
        napi_is_arraybuffer(env, buffer, &plain) == napi_ok && plain;
}

static napi_value scan(napi_env env, napi_callback_info info) {
    napi_value args[5], result;
    size_t argc = 5, width, rows, length = 0;
    double first = 0;
    napi_valuetype kind;
    void *data, *query, *matrix = NULL, *out;
    if (napi_get_cb_info(env, info, &argc, args, NULL, &data) != napi_ok) return NULL;
    if (!argc) {
        release(data);
        napi_get_undefined(env, &result);
        return result;
    }
    if ((argc != 3 && argc != 4) || !view(env, args[0], napi_float32_array, &width, &query) ||
        !view(env, args[2], napi_float64_array, &rows, &out) ||
        width > 32768 || rows > 8192 || width * rows > 8388608 ||
        (argc == 4 && (napi_get_value_double(env, args[3], &first) != napi_ok ||
                       !(first >= 0 && first < rows) || first != (unsigned)first)) ||
        napi_typeof(env, args[1], &kind) != napi_ok ||
        (kind != napi_null && (!view(env, args[1], napi_float32_array, &length, &matrix) ||
                               length % width || length > width * (rows - (size_t)first) ||
                               (argc == 3 && length != width * rows)))) {
        napi_throw_type_error(env, NULL, "Invalid CUDA vector batch");
        return NULL;
    }
    bool ok = compute(data, query, matrix, out, (unsigned)width, (unsigned)rows,
                      (size_t)first * width * sizeof(float), length * sizeof(float));
    if (!ok) release(data);
    napi_get_boolean(env, ok, &result);
    return result;
}

static napi_value create(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value fn;
    Scanner *s = calloc(1, sizeof *s);
    if (!s || cuInit(0) || cuDeviceGet(&s->device, 0) ||
        napi_create_function(env, "scan", NAPI_AUTO_LENGTH, scan, s, &fn) != napi_ok ||
        napi_add_finalizer(env, fn, s, finalize, NULL, NULL) != napi_ok) {
        free(s);
        napi_throw_error(env, NULL, "CUDA device unavailable");
        return NULL;
    }
    return fn;
}

NAPI_MODULE_INIT() {
    (void)exports;
    napi_value fn;
    if (napi_create_function(env, "create", NAPI_AUTO_LENGTH, create, NULL, &fn) != napi_ok) return NULL;
    return fn;
}
