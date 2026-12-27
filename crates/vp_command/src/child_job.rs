//! Ends a child process together with this process on Windows.

use std::{
    io::{Error, Result},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
    process::{Command, ExitStatus},
};

use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation, SetInformationJobObject,
};

use crate::ConsoleCtrlGuard;

/// Run the command as if it replaced this process, and return its exit status.
///
/// This is the closest that Windows gets to `exec_in_place`: Ctrl+C is left to the
/// command, and the command ends when this process is terminated.
pub fn run_in_place(cmd: &mut Command) -> Result<ExitStatus> {
    // Without this, Ctrl+C would end this process at once, and with it the command,
    // which would then not finish its own cleanup.
    let _guard = ConsoleCtrlGuard::install();
    let mut child = cmd.spawn()?;
    let _job = ChildJob::assign(child.as_raw_handle());
    child.wait()
}

/// While alive, ties a child process to this process: when this process ends, even
/// through `TerminateProcess`, Windows ends the child too.
///
/// A process manager stops only the process that it started. Windows does not stop the
/// children of that process, so a server would keep running. This process therefore holds
/// the only handle to a job object that contains the child. Windows closes the handle
/// with this process, and closing it ends the child.
///
/// The processes that the child starts do not join the job, so a background process
/// can still outlive this process. Node.js ends its own children in the same way.
/// The trampoline does the same for `vp.exe` (`crates/vp_trampoline/src/win.rs`).
///
/// This process must not end on Ctrl+C meanwhile (`ConsoleCtrlGuard`).
pub(crate) struct ChildJob {
    _job: OwnedHandle,
}

impl ChildJob {
    /// Keep the returned value until the child exits, because dropping it ends the child.
    ///
    /// Without a job the child runs as usual, so a failure returns `None`. For example,
    /// Windows refuses a child that has already exited.
    #[must_use]
    pub(crate) fn assign(child: RawHandle) -> Option<Self> {
        Self::try_assign(child)
            .inspect_err(|error| tracing::debug!("Could not assign the child to a job: {error}"))
            .ok()
    }

    fn try_assign(child: RawHandle) -> Result<Self> {
        // SAFETY: creates an unnamed job object. No child inherits its handle.
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err(Error::last_os_error());
        }
        // SAFETY: the call above returned this handle, and nothing else owns it.
        let job = unsafe { OwnedHandle::from_raw_handle(job) };

        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
        // SAFETY: the pointer and the size describe `limits`, which this class expects.
        let limited = unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of_val(&limits) as u32,
            )
        };
        // SAFETY: the job handle is valid. Windows checks the process handle.
        if limited == 0 || unsafe { AssignProcessToJobObject(job.as_raw_handle(), child) } == 0 {
            return Err(Error::last_os_error());
        }
        Ok(Self { _job: job })
    }
}
