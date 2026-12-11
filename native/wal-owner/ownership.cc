#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <node_api.h>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>

namespace {
struct Handle {
  HANDLE value = INVALID_HANDLE_VALUE;
  ~Handle() { close(); }
  void close() {
    if (value != INVALID_HANDLE_VALUE) CloseHandle(value);
    value = INVALID_HANDLE_VALUE;
  }
};

struct Ownership {
  Handle directory;
  Handle lock;
  Handle database;
  std::wstring database_path;
};

// One qualification writer per process. Do not tie kernel ownership to a JS
// object, an environment cleanup hook, or a worker's IPC state.
std::mutex owner_mutex;
Ownership* process_owner = nullptr;
napi_value fail(napi_env env, const char* code) {
  napi_throw_error(env, code, code);
  return nullptr;
}

bool regular_single_link(HANDLE handle) {
  BY_HANDLE_FILE_INFORMATION info{};
  return GetFileInformationByHandle(handle, &info) && info.nNumberOfLinks == 1 &&
         !(info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT));
}

bool supported_leaf(const std::wstring& path) {
  Handle file;
  file.value = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES,
                           FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                           OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
                           nullptr);
  if (file.value == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_NOT_FOUND;
  return regular_single_link(file.value);
}

napi_value acquire(napi_env env, napi_callback_info info) {
  std::lock_guard<std::mutex> guard(owner_mutex);
  if (process_owner) return fail(env, "WAL_OWNER_ALREADY_HELD");
  size_t argc = 1;
  napi_value argument;
  size_t length = 0;
  if (napi_get_cb_info(env, info, &argc, &argument, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_string_utf16(env, argument, nullptr, 0, &length) != napi_ok ||
      length == 0 || length > 32760) return fail(env, "WAL_OWNER_PATH_UNSUPPORTED");
  std::u16string raw(length + 1, u'\0');
  if (napi_get_value_string_utf16(env, argument, raw.data(), raw.size(), &length) != napi_ok)
    return fail(env, "WAL_OWNER_PATH_UNSUPPORTED");
  std::wstring input(raw.begin(), raw.begin() + length);
  if (input.find(L'\0') != std::wstring::npos || input.size() < 3 || input[1] != L':' ||
      input[2] != L'\\' || input.find(L':', 2) != std::wstring::npos)
    return fail(env, "WAL_OWNER_PATH_UNSUPPORTED");

  auto owner = std::make_unique<Ownership>();
  owner->directory.value = CreateFileW(input.c_str(), FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
  if (owner->directory.value == INVALID_HANDLE_VALUE) return fail(env, "WAL_OWNER_PATH_UNSUPPORTED");
  FILE_STANDARD_INFO standard{};
  FILE_CASE_SENSITIVE_INFO casing{};
  wchar_t filesystem[16]{};
  if (!GetFileInformationByHandleEx(owner->directory.value, FileStandardInfo, &standard, sizeof(standard)) ||
      !standard.Directory ||
      !GetFileInformationByHandleEx(owner->directory.value, FileCaseSensitiveInfo, &casing, sizeof(casing)) ||
      casing.Flags != 0 ||
      !GetVolumeInformationByHandleW(owner->directory.value, nullptr, 0, nullptr, nullptr,
                                     nullptr, filesystem, 16) || wcscmp(filesystem, L"NTFS") != 0)
    return fail(env, "WAL_OWNER_PATH_UNSUPPORTED");
  std::wstring directory(32768, L'\0');
  DWORD size = GetFinalPathNameByHandleW(owner->directory.value, directory.data(),
                                        static_cast<DWORD>(directory.size()), VOLUME_NAME_GUID);
  if (!size || size >= directory.size()) return fail(env, "WAL_OWNER_PATH_UNSUPPORTED");
  directory.resize(size);
  if (!directory.starts_with(L"\\\\?\\Volume{")) return fail(env, "WAL_OWNER_PATH_UNSUPPORTED");
  if (directory.back() != L'\\') directory += L'\\';
  const auto lock_path = directory + L"market-monitor.owner";
  owner->lock.value = CreateFileW(lock_path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
                                 OPEN_ALWAYS, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (owner->lock.value == INVALID_HANDLE_VALUE) {
    return fail(env, GetLastError() == ERROR_SHARING_VIOLATION
        ? "WAL_OWNER_ALREADY_HELD" : "WAL_OWNER_PATH_UNSUPPORTED");
  }
  const auto database = directory + L"market-monitor.qualification.db";
  if (!regular_single_link(owner->lock.value) ||
      !supported_leaf(database + L"-wal") || !supported_leaf(database + L"-shm") ||
      !supported_leaf(database + L"-journal"))
    return fail(env, "WAL_OWNER_PATH_UNSUPPORTED");
  owner->database.value = CreateFileW(database.c_str(), FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (owner->database.value == INVALID_HANDLE_VALUE || !regular_single_link(owner->database.value))
    return fail(env, "WAL_OWNER_PATH_UNSUPPORTED");
  napi_value result, path;
  const std::u16string utf16(database.begin(), database.end());
  if (napi_create_object(env, &result) != napi_ok ||
      napi_create_string_utf16(env, utf16.data(), utf16.size(), &path) != napi_ok ||
      napi_set_named_property(env, result, "databasePath", path) != napi_ok)
    return fail(env, "WAL_OWNER_NATIVE_FAILURE");
  // Windows closes these handles on process exit, including forced termination.
  owner->database_path = database;
  process_owner = owner.release();
  return result;
}

napi_value inspect_storage(napi_env env, napi_callback_info) {
  std::lock_guard<std::mutex> guard(owner_mutex);
  if (!process_owner) return fail(env, "WAL_OWNER_NOT_HELD");
  const auto& database = process_owner->database_path;
  const auto root = database.substr(0, database.find(L'\\', 4) + 1);
  ULARGE_INTEGER available{}, total{}, free{};
  if (!GetDiskFreeSpaceExW(root.c_str(), &available, &total, &free))
    return fail(env, "WAL_STORAGE_UNAVAILABLE");
  napi_value result;
  if (napi_create_object(env, &result) != napi_ok) return fail(env, "WAL_STORAGE_UNAVAILABLE");
  auto add = [&](const char* name, uint64_t value) {
    napi_value bytes;
    return napi_create_bigint_uint64(env, value, &bytes) == napi_ok &&
           napi_set_named_property(env, result, name, bytes) == napi_ok;
  };
  struct File { const char* name; std::wstring path; bool required; };
  const File files[] = {
    {"main", database, true},
    {"wal", database + L"-wal", false},
    {"shm", database + L"-shm", false},
    {"journal", database + L"-journal", false},
    {"lease", database.substr(0, database.rfind(L'\\') + 1) + L"market-monitor.owner", true},
  };
  auto allocation = [](HANDLE handle, uint64_t& bytes) {
    FILE_STANDARD_INFO info{};
    if (!GetFileInformationByHandleEx(handle, FileStandardInfo, &info, sizeof(info)) ||
        info.AllocationSize.QuadPart < 0) return false;
    bytes = static_cast<uint64_t>(info.AllocationSize.QuadPart);
    return true;
  };
  for (const auto& file : files) {
    uint64_t bytes = 0;
    if (file.name == std::string("lease")) {
      if (!allocation(process_owner->lock.value, bytes)) return fail(env, "WAL_STORAGE_UNAVAILABLE");
    } else {
      Handle handle;
      handle.value = CreateFileW(file.path.c_str(), FILE_READ_ATTRIBUTES,
          FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
          nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
      if (handle.value == INVALID_HANDLE_VALUE) {
        if (file.required || GetLastError() != ERROR_FILE_NOT_FOUND)
          return fail(env, "WAL_STORAGE_UNAVAILABLE");
      } else if (!regular_single_link(handle.value) || !allocation(handle.value, bytes)) {
        return fail(env, "WAL_STORAGE_UNAVAILABLE");
      }
    }
    if (!add(file.name, bytes)) return fail(env, "WAL_STORAGE_UNAVAILABLE");
  }
  const auto directory = database.substr(0, database.rfind(L'\\') + 1);
  WIN32_FIND_DATAW entry{};
  HANDLE search = FindFirstFileW((directory + L"*").c_str(), &entry);
  if (search == INVALID_HANDLE_VALUE) return fail(env, "WAL_STORAGE_UNAVAILABLE");
  uint64_t auxiliary = 0;
  unsigned count = 0;
  bool valid = true;
  do {
    const std::wstring name(entry.cFileName);
    if (name == L"." || name == L"..") continue;
    if (++count > 64 || (entry.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) {
      valid = false;
      break;
    }
    bool counted = false;
    for (const auto& file : files)
      if (_wcsicmp((directory + name).c_str(), file.path.c_str()) == 0) counted = true;
    if (counted) continue;
    Handle handle;
    handle.value = CreateFileW((directory + name).c_str(), FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    uint64_t bytes = 0;
    if (handle.value == INVALID_HANDLE_VALUE || !regular_single_link(handle.value) ||
        !allocation(handle.value, bytes) || UINT64_MAX - auxiliary < bytes) {
      valid = false;
      break;
    }
    auxiliary += bytes;
  } while (FindNextFileW(search, &entry));
  const DWORD end = GetLastError();
  FindClose(search);
  if (!valid || end != ERROR_NO_MORE_FILES || !add("auxiliary", auxiliary))
    return fail(env, "WAL_STORAGE_UNAVAILABLE");
  if (!add("available", available.QuadPart) || !add("capacity", total.QuadPart))
    return fail(env, "WAL_STORAGE_UNAVAILABLE");
  return result;
}

napi_value file_allocation(napi_env env, napi_callback_info info) {
  size_t count = 1, length = 0;
  napi_value arg, result;
  if (napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) != napi_ok || count != 1 ||
      napi_get_value_string_utf16(env, arg, nullptr, 0, &length) != napi_ok || length == 0 || length > 512)
    return fail(env, "WAL_STORAGE_UNAVAILABLE");
  std::u16string text(length + 1, u'\0');
  if (napi_get_value_string_utf16(env, arg, text.data(), text.size(), &length) != napi_ok)
    return fail(env, "WAL_STORAGE_UNAVAILABLE");
  std::wstring path(text.begin(), text.begin() + length);
  if (path.find(L'\0') != std::wstring::npos) return fail(env, "WAL_STORAGE_UNAVAILABLE");
  Handle file;
  file.value = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  FILE_STANDARD_INFO standard{};
  if (file.value == INVALID_HANDLE_VALUE || !regular_single_link(file.value) ||
      !GetFileInformationByHandleEx(file.value, FileStandardInfo, &standard, sizeof(standard)) ||
      standard.AllocationSize.QuadPart < 0 ||
      napi_create_bigint_uint64(env, standard.AllocationSize.QuadPart, &result) != napi_ok)
    return fail(env, "WAL_STORAGE_UNAVAILABLE");
  return result;
}

napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor methods[] = {
    {"acquire", nullptr, acquire, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"inspectStorage", nullptr, inspect_storage, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"fileAllocation", nullptr, file_allocation, nullptr, nullptr, nullptr, napi_default, nullptr}
  };
  return napi_define_properties(env, exports, 3, methods) == napi_ok ? exports : nullptr;
}
}  // namespace

NAPI_MODULE(wal_owner, init)
