//! Minimal MSVC startup for the Windows shim.

use core::alloc::{GlobalAlloc, Layout};

use super::{ExitProcess, Handle, stderr_write};

// LLVM can emit calls to memcpy, memcmp, and wcslen even with no_std.
#[link(name = "vcruntime")]
#[link(name = "ucrt")]
unsafe extern "C" {}

// Keep this block separate so Rust links the initializer from msvcrt.lib
// as a static symbol instead of importing it from a DLL.
#[link(name = "msvcrt", kind = "static")]
unsafe extern "C" {
    fn __security_init_cookie();
}

#[unsafe(export_name = "mainCRTStartup")]
pub extern "system" fn start() -> ! {
    // SAFETY: Initialize the MSVC security cookie before running any shim code.
    // https://learn.microsoft.com/cpp/c-runtime-library/reference/security-init-cookie
    unsafe { __security_init_cookie() };
    crate::main()
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    // Allocation failures also reach this handler. It must not allocate.
    stderr_write(b"vite-plus shim: internal failure\n");
    unsafe { ExitProcess(1) }
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetProcessHeap() -> Handle;
    fn HeapAlloc(heap: Handle, flags: u32, bytes: usize) -> *mut u8;
    fn HeapFree(heap: Handle, flags: u32, memory: *mut u8) -> i32;
}

// HeapAlloc guarantees 16-byte alignment on Win64 and 8 on Win32.
const HEAP_ALIGNMENT: usize = 2 * size_of::<usize>();

struct ProcessHeap;

#[global_allocator]
static HEAP: ProcessHeap = ProcessHeap;

// SAFETY: The default process heap serializes access and outlives the shim.
// Reject alignments beyond HeapAlloc's guarantee. The shim only needs
// Vec<u8> and Vec<u16>.
unsafe impl GlobalAlloc for ProcessHeap {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.align() > HEAP_ALIGNMENT {
            return core::ptr::null_mut();
        }
        unsafe { HeapAlloc(GetProcessHeap(), 0, layout.size()) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, _: Layout) {
        unsafe { HeapFree(GetProcessHeap(), 0, ptr) };
    }
}
