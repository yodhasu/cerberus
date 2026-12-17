#!/usr/bin/env bash
set -euo pipefail

# Bootstrap script for Ubuntu 24.04 on Oracle Cloud (OCI) — supports both arm64 (Ampere A1) and amd64 (E4/E5).
echo "[1/3] Installing Docker Engine & Compose plugin..."
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg apt-transport-https
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER" || true

echo "[2/3] Installing gVisor (runsc) via official APT repo..."
curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor --yes -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" | sudo tee /etc/apt/sources.list.d/gvisor.list > /dev/null
sudo apt-get update && sudo apt-get install -y runsc
sudo runsc install
sudo systemctl restart docker

echo "[3/3] Opening local iptables port 4100 (remember to also allow TCP 4100 in OCI VCN Security List, or use Tailscale)..."
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 4100 -j ACCEPT || true

echo "Done! Log out/in (for docker group), copy .env.example -> .env, and run:"
echo "  docker compose -f docker-compose.yml -f docker-compose.gvisor.yml up -d --build"
