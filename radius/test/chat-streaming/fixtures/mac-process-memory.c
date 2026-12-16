// Diagnostic-only OS counters. Does not attach a debugger or execute in targets.
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>

static void json_string(const char *s) {
  putchar('"');
  for (const unsigned char *p = (const unsigned char *)s; *p; ++p) {
    if (*p == '"' || *p == '\\') printf("\\%c", *p);
    else if (*p < 32) printf("\\u%04x", *p);
    else putchar(*p);
  }
  putchar('"');
}

int main(int argc, char **argv) {
  if (argc < 4 || argc > 67 || strcmp(argv[1], "--root") || argv[2][0] != '/') {
    fprintf(stderr, "Usage: mac-process-memory --root /owned/executable/root PID... (1-64)\n");
    return 2;
  }
  char root[PATH_MAX];
  if (!realpath(argv[2], root)) { perror("root"); return 2; }
  size_t root_len = strlen(root);
  if (root_len < 2) { fprintf(stderr, "Root must be scoped\n"); return 2; }
  int pids[64];
  for (int i = 3; i < argc; ++i) {
    errno = 0; char *end = NULL; long value = strtol(argv[i], &end, 10);
    if (errno || !argv[i][0] || *end || value <= 0 || value > INT_MAX) {
      fprintf(stderr, "Invalid PID\n"); return 2;
    }
    pids[i - 3] = (int)value;
  }
  printf("{\"schemaVersion\":1,\"source\":\"proc_pid_rusage RUSAGE_INFO_V4\",\"processes\":[");
  for (int i = 0; i < argc - 3; ++i) {
    const int pid = pids[i];
    char path[PROC_PIDPATHINFO_MAXSIZE] = {0};
    if (i) putchar(',');
    printf("{\"pid\":%d", pid);
    if (proc_pidpath(pid, path, sizeof(path)) <= 0) {
      printf(",\"error\":\"proc_pidpath failed\",\"errno\":%d}", errno); continue;
    }
    if (strncmp(path, root, root_len) || path[root_len] != '/') {
      printf(",\"error\":\"executable outside owned root\"}"); continue;
    }
    struct rusage_info_v4 usage = {0};
    if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&usage) != 0) {
      printf(",\"error\":\"proc_pid_rusage failed\",\"errno\":%d}", errno); continue;
    }
    // Preserve the birth stamp as a string: long host uptimes can exceed the
    // exact integer range of JavaScript. It disambiguates subsequent PID reuse.
    if (!usage.ri_proc_start_abstime || usage.ri_proc_exit_abstime) {
      printf(",\"error\":\"not a live process\"}"); continue;
    }
    printf(",\"executable\":"); json_string(path);
    printf(",\"startAbsTime\":\"%" PRIu64 "\",\"physicalFootprintBytes\":%" PRIu64
           ",\"residentBytes\":%" PRIu64 ",\"wiredBytes\":%" PRIu64
           ",\"lifetimePeakFootprintBytes\":%" PRIu64
           ",\"pageins\":%" PRIu64 ",\"userTime\":%" PRIu64 ",\"systemTime\":%" PRIu64 "}",
           usage.ri_proc_start_abstime, usage.ri_phys_footprint, usage.ri_resident_size,
           usage.ri_wired_size, usage.ri_lifetime_max_phys_footprint, usage.ri_pageins,
           usage.ri_user_time, usage.ri_system_time);
  }
  puts("]}");
  return 0;
}
