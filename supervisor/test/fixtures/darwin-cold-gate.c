#include <unistd.h>

// Delay the native gate before main opens any of the launch channels.
__attribute__((constructor)) static void cold_start(void) {
    sleep(3);
}
