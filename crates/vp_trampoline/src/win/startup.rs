//! Startup for Windows MSVC builds with aborting panics and the dynamic CRT.
//! A small panic handler keeps std's formatting and backtrace code out of each shim.

use core::alloc::{GlobalAlloc, Layout};

use super::{ExitProcess, Handle, stderr_write};

// LLVM can generate calls such as memcpy, memcmp and wcslen even with no_std.
#[link(name = "vcruntime")]
#[link(name = "ucrt")]
unsafe extern "C" {}

// MSVC supplies the cookie initializer as a static object in msvcrt.lib.
#[link(name = "msvcrt", kind = "static")]
unsafe extern "C" {
    fn __security_init_cookie();
}

#[unsafe(export_name = "mainCRTStartup")]
pub extern "system" fn start() -> ! {
    // SAFETY: This is the process entry point. Initialize the MSVC security
    // cookie before calling any code that could use it.
    // https://learn.microsoft.com/cpp/c-runtime-library/reference/security-init-cookie
    unsafe { __security_init_cookie() };
    crate::main()
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    // The allocator can fail. Keep this path allocation-free.
    stderr_write(b"vite-plus shim: internal failure\n");
    unsafe { ExitProcess(1) }
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetProcessHeap() -> Handle;
    fn HeapAlloc(heap: Handle, flags: u32, bytes: usize) -> *mut u8;
    fn HeapFree(heap: Handle, flags: u32, memory: *mut u8) -> i32;
}

struct ProcessHeap;

#[global_allocator]
static HEAP: ProcessHeap = ProcessHeap;

// SAFETY: The default process heap serializes access and outlives the shim.
// HeapAlloc guarantees 16-byte alignment on Win64 and 8 on Win32. Reject
// larger alignments. The shim only allocates Vec<u8> and Vec<u16>.
unsafe impl GlobalAlloc for ProcessHeap {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.align() > 2 * size_of::<usize>() {
            return core::ptr::null_mut();
        }
        unsafe { HeapAlloc(GetProcessHeap(), 0, layout.size()) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, _: Layout) {
        unsafe { HeapFree(GetProcessHeap(), 0, ptr) };
    }
}
