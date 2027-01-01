#include <node_api.h>
#include <string.h>

#ifdef AM_BLOOD
#include "am.h"
#else
extern void am_dot6(const float *, size_t, const float *, const float *, const float *,
                    const float *, const float *, const float *, double (*)[6]);
#endif

// No calls back into JS, retained handles or pointers across calls. Use stack
// output even if a direct caller has aliased an input with the result view.
static napi_value dot6(napi_env env, napi_callback_info info) {
    napi_value args[9], result;
    size_t argc = 9, width = 0;
    void *data[8];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 8) goto invalid;
    for (size_t i = 0; i < 8; ++i) {
        napi_typedarray_type type;
        size_t length;
        napi_value buffer;
        bool plain;
        if (napi_get_typedarray_info(env, args[i], &type, &length, &data[i], &buffer, NULL) != napi_ok ||
            !data[i] || !length || napi_is_arraybuffer(env, buffer, &plain) != napi_ok || !plain) goto invalid;
        if (!i) width = length;
        if (i < 7 ? type != napi_float32_array || length != width
                  : type != napi_float64_array || length != 6) goto invalid;
    }
    double dots[6];
#ifdef AM_BLOOD
    int32_t ok = am_dot6(data[0], width, data[1], width, data[2], width, data[3], width,
                         data[4], width, data[5], width, data[6], width, dots, 6);
    if (blood_last_trap_code() || ok != 1) {
        napi_throw_error(env, NULL, "Blood vector scoring failed");
        return NULL;
    }
#else
    am_dot6(data[0], width, data[1], data[2], data[3], data[4], data[5], data[6], &dots);
#endif
    memcpy(data[7], dots, sizeof dots);
    if (napi_get_boolean(env, true, &result) == napi_ok) return result;
invalid:
    napi_throw_type_error(env, NULL, "Expected seven equal nonempty Float32Arrays and a Float64Array(6)");
    return NULL;
}

NAPI_MODULE_INIT() {
    napi_value fn;
    if (napi_create_function(env, "dot6", NAPI_AUTO_LENGTH, dot6, NULL, &fn) != napi_ok) return NULL;
    return fn;
}
