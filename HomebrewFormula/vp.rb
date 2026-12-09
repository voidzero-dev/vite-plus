# frozen_string_literal: true

require "digest"

class Vp < Formula
  # Keep this helper in the formula: Homebrew also loads the copy saved in the keg.
  module Preview
    REGISTRY = "https://registry-bridge.viteplus.dev"

    def self.resolve(ref, platform)
      unless ref.match?(/\A(?:[1-9]\d*|[a-fA-F0-9]{40})\z/)
        raise ArgumentError, "HOMEBREW_VP_PR_VERSION must be a PR number or a full commit SHA"
      end

      sha = ref.downcase
      unless sha.match?(/\A[a-f0-9]{40}\z/)
        headers = Utils::Curl.curl_headers(
          "--max-time", "30", "#{REGISTRY}/voidzero-dev/vite-plus@#{ref}",
          wanted_headers: ["x-commit-key"]
        )
        key = headers.fetch(:responses).last.fetch(:headers).fetch("x-commit-key", "")
        sha = key[/\Avoidzero-dev:vite-plus:([a-f0-9]{40})\z/, 1]
        raise "No published Vite+ preview for PR #{ref}; apply the preview-build label first" unless sha
      end

      preview_version = "0.0.0-commit.#{sha}"
      package = "@voidzero-dev/vite-plus-cli-#{platform}"
      # Build subprocesses must use the same commit and need no metadata network access.
      cache = HOMEBREW_CACHE/"vp-preview/#{sha}-#{platform}.json"
      metadata = if cache.file?
        JSON.parse(cache.read)
      else
        result = Utils::Curl.curl_output(
          "--fail", "--silent", "--show-error", "--max-time", "30",
          "#{REGISTRY}/#{package}/#{preview_version}"
        )
        result.assert_success!
        JSON.parse(result.stdout)
      end
      if metadata["name"] != package || metadata["version"] != preview_version
        raise "Preview metadata does not match #{package}@#{preview_version}"
      end

      dist = metadata.fetch("dist")
      shasum = dist.fetch("shasum")
      download_url = "#{REGISTRY}/tarballs/#{package}/#{preview_version}/#{shasum}.tgz"
      integrity = dist.fetch("integrity")
      if !shasum.match?(/\A[a-f0-9]{40}\z/) || dist["tarball"] != download_url ||
         !integrity.match?(%r{\Asha512-[A-Za-z0-9+/]{86}==\z})
        raise "Preview metadata has an invalid download URL or checksum"
      end

      resource = Resource.new("vp-preview") do
        url download_url
        version preview_version
      end
      # npm publishes SHA-512. Verify it before deriving Homebrew's SHA-256;
      # the normal formula fetch reuses this archive from Homebrew's download cache.
      archive = resource.cached_download
      resource.fetch(verify_download_integrity: false, quiet: true) unless archive.file?
      digest = Digest::SHA512.file(archive).base64digest
      if "sha512-#{digest}" != integrity
        resource.clear_cache
        raise "Vite+ preview checksum mismatch"
      end
      unless cache.file?
        cache.dirname.mkpath
        cache.atomic_write(JSON.generate(metadata))
      end
      ENV["HOMEBREW_VP_PR_VERSION"] = sha
      { version: preview_version, url: download_url, sha256: Digest::SHA256.file(archive).hexdigest }
    end
  end
  desc "Unified toolchain for the web"
  homepage "https://viteplus.dev/"
  license "MIT"

  preview_ref = ENV["HOMEBREW_VP_PR_VERSION"].presence

  # BEGIN RELEASE ASSETS
  on_macos do
    on_arm do
      url "https://github.com/voidzero-dev/vite-plus/releases/download/v1.9.0/vp-aarch64-apple-darwin.tar.gz"
      sha256 "3892f5095548a21a26baf25c5828e013905a81b3c69c48e8961434a717ed8978"
    end
    on_intel do
      url "https://github.com/voidzero-dev/vite-plus/releases/download/v1.9.0/vp-x86_64-apple-darwin.tar.gz"
      sha256 "8db21c641cf5c2e6418dd945274b8940acdb8461d6cd92395d687eb97aff19fd"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/voidzero-dev/vite-plus/releases/download/v1.9.0/vp-aarch64-unknown-linux-gnu.tar.gz"
      sha256 "3a310c1bef70d54da7b3f2ab281b3647ee1c0ffb0b455c121c6bf2e80cbf7f6e"
    end
    on_intel do
      url "https://github.com/voidzero-dev/vite-plus/releases/download/v1.9.0/vp-x86_64-unknown-linux-gnu.tar.gz"
      sha256 "6de6fe854bd3b769d0326e7b2e24ae776aa8bc09f60479b1628a8832b1dcef9b"
    end
  end
  # END RELEASE ASSETS

  if preview_ref
    os = OS.mac? ? "darwin" : "linux"
    arch = Hardware::CPU.arm? ? "arm64" : "x64"
    gnu_suffix = "-gnu" if OS.linux?
    platform = "#{os}-#{arch}#{gnu_suffix}"
    preview = Preview.resolve(preview_ref, platform)
    url preview.fetch(:url)
    version preview.fetch(:version)
    sha256 preview.fetch(:sha256)
  end

  conflicts_with "vite-plus", because: "both install vp, vpr, and vpx"

  def install
    libexec.install "vp", "vp-install-lock.yaml"
    bin.install_symlink libexec/"vp"
    bin.install_symlink "vp" => "vpr"
    bin.install_symlink "vp" => "vpx"
  end

  def caveats
    <<~EOS
      Run vp to install your dependencies and configure your shell.
      First use needs access to the Node.js download service and your npm registry.
      vp and pnpm read ~/.npmrc or NPM_CONFIG_USERCONFIG, including registry credentials.
    EOS
  end

  test do
    # vp ignores VP_HOME and keeps its data in the default directories under HOME.
    ENV["HOME"] = testpath
    %w[XDG_DATA_HOME XDG_CONFIG_HOME XDG_CACHE_HOME XDG_STATE_HOME].each { |name| ENV.delete(name) }
    ENV["VP_NODE_MANAGER"] = "yes"
    ENV["VP_PM_MANAGER"] = "yes"
    ENV["VP_SELF_SETUP_NO_MODIFY_PATH"] = "1"
    data = testpath/".local/share/vite-plus"
    ENV.prepend_path "PATH", data/"bin"
    ENV.append_path "PATH", data/"fallback-bin"
    assert_match version.to_s, shell_output("#{bin}/vp --version")
    assert_match "Homebrew", shell_output("#{bin}/vp env doctor node")
    assert_path_exists data/"cli-packages/#{version}"
    refute_path_exists data/"current"
  end
end
