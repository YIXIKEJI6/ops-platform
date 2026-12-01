import { SshFailure } from "../../server/team-password-host.ts";

export const exampleHostKey="ssh-ed25519 "+Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020","hex"),Buffer.alloc(32,7)
]).toString("base64");
export const fixturePassword="fixture-only-SSH!  ";
export const fixtureReading={cpu:19,vcpu:2,memoryKiB:1000,availableKiB:580,rootDiskKiB:1000,rootDiskUsedKiB:280,uptimeSeconds:100};

export function fixtureTransport() {
  return {
    key:exampleHostKey,password:fixturePassword,calls:0,platform:"linux",
    async identify() {return {key:this.key,platform:this.platform};},
    async sample(endpoint,pin,password) {
      this.calls++;
      this.lastEndpoint=endpoint;
      if (pin!==this.key) throw new SshFailure("identity");
      if (password!==this.password) throw new SshFailure("password");
      const sections = this.inventorySections ?? (this.inventory ? [this.inventory] : []);
      return [this.reading ?? fixtureReading, ...sections].map(section=>JSON.stringify(section)).join("\r\n");
    }
  };
}
