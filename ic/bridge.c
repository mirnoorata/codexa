// Bun implements the stable N-API ABI. No libnode is linked.
// The IC compiler emits unchecked array accesses. Derive all byte counts
// from the actual strings, bound them to IC's i32 range, and own the buffers.
#include <node_api.h>
#include <stdlib.h>
#include "retrieval.c"

static napi_value fail(napi_env env) {
    napi_throw_error(env, NULL, "Invalid Instacalc arguments or allocation failure");
    return NULL;
}

static napi_value text_op(napi_env env, napi_callback_info info) {
    napi_value args[3], result = NULL;
    size_t count = 3, lengths[3];
    char *input[3] = {NULL}, *output = NULL;
    void *mode;
    if (napi_get_cb_info(env, info, &count, args, NULL, &mode) != napi_ok ||
        count != (mode ? 3 : 1)) return fail(env);

    for (size_t i = 0; i < count; i++) {
        if (napi_get_value_string_utf8(env, args[i], NULL, 0, &lengths[i]) != napi_ok ||
            lengths[i] > INT32_MAX / 2) goto done;
        input[i] = malloc(lengths[i] + 1);
        if (!input[i] || napi_get_value_string_utf8(env, args[i], input[i],
                lengths[i] + 1, &lengths[i]) != napi_ok) goto done;
    }
    size_t cap = 2 * lengths[0];
    output = malloc(cap + 1);
    if (!output) goto done;
    int32_t len = ic_normalize((uint8_t *)input[0], lengths[0], (uint8_t *)output, cap);
    if (len < 0 || (size_t)len > cap) goto done;
    if (mode) {
        double value = ic_score((uint8_t *)output, len, (uint8_t *)input[1], lengths[1],
                                (uint8_t *)input[2], lengths[2]);
        if (napi_create_double(env, value, &result) != napi_ok) result = NULL;
    } else if (napi_create_string_utf8(env, output, len, &result) != napi_ok) {
        result = NULL;
    }
done:
    for (size_t i = 0; i < count; i++) free(input[i]);
    free(output);
    return result ? result : fail(env);
}

static napi_value metric(napi_env env, napi_callback_info info) {
    napi_value args[5], result;
    size_t count = 5;
    double x[5];
    void *mode;
    if (napi_get_cb_info(env, info, &count, args, NULL, &mode) != napi_ok ||
        count != (mode ? 5 : 2)) return fail(env);
    for (size_t i = 0; i < count; i++) {
        if (napi_get_value_double(env, args[i], &x[i]) != napi_ok) return fail(env);
    }
    double value = mode ? ic_bm25(x[0], x[1], x[2], x[3], x[4]) : ic_reciprocal(x[0], x[1]);
    return napi_create_double(env, value, &result) == napi_ok ? result : fail(env);
}

static napi_value similarity(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t count = 2, length[2];
    void *data[2];
    if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok ||
        count != 2) return fail(env);
    for (size_t i = 0; i < 2; i++) {
        napi_typedarray_type type;
        if (napi_get_typedarray_info(env, args[i], &type, &length[i], &data[i], NULL, NULL) != napi_ok ||
            type != napi_float64_array || !data[i] || !length[i] || length[i] > INT32_MAX) return fail(env);
    }
    if (length[0] != length[1]) return fail(env);
    double value = ic_similarity(data[0], data[1], length[0]);
    return napi_create_double(env, value, &result) == napi_ok ? result : fail(env);
}

NAPI_MODULE_INIT() {
    static int flag;
    napi_property_descriptor methods[] = {
        {.utf8name = "similarity", .method = similarity},
        {.utf8name = "normalize", .method = text_op},
        {.utf8name = "score", .method = text_op, .data = &flag},
        {.utf8name = "bm25", .method = metric, .data = &flag},
        {.utf8name = "reciprocal", .method = metric}
    };
    return napi_define_properties(env, exports, sizeof(methods) / sizeof(*methods), methods) == napi_ok ? exports : fail(env);
}
