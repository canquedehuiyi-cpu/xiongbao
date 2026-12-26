import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { SignedXml } from "xml-crypto";

/** One DER value: its tag, its length, its content. */
function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  const length =
    body.length < 128
      ? [body.length]
      : body.length < 256
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

/**
 * A key and the self-signed certificate that carries it, which is how SAML publishes a key. Made here
 * rather than kept as a file, so no private key sits in the repository.
 */
function selfSigned() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  // sha256WithRSAEncryption, and commonName.
  const algorithm = der(
    0x30,
    der(0x06, Buffer.from("2a864886f70d01010b", "hex")),
    der(0x05),
  );
  const name = der(
    0x30,
    der(
      0x31,
      der(
        0x30,
        der(0x06, Buffer.from("550403", "hex")),
        der(0x0c, Buffer.from("saml.acme.test")),
      ),
    ),
  );
  const time = (at: Date) =>
    der(
      0x18,
      Buffer.from(`${at.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`),
    );
  const day = 86_400_000;
  const body = der(
    0x30,
    der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(8)])),
    algorithm,
    name,
    der(
      0x30,
      time(new Date(Date.now() - day)),
      time(new Date(Date.now() + day)),
    ),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const certificate = der(
    0x30,
    body,
    algorithm,
    der(0x03, Buffer.from([0]), sign("sha256", body, privateKey)),
  );
  return {
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    certificate: certificate.toString("base64"),
  };
}

/** A company's SAML identity provider: its metadata, and signed answers to a sign-in request. */
export function createCompanySaml(entityId: string) {
  const { privateKey, certificate } = selfSigned();
  const origin = new URL(entityId).origin;
  const acs = (base: string, providerId: string) =>
    `${base}/api/auth/sso/saml2/sp/acs/${providerId}`;

  return {
    entityId,
    /** What an administrator types in to register it. */
    config: (base: string, providerId: string) => ({
      entryPoint: `${origin}/sso`,
      cert: certificate,
      callbackUrl: `${base}/`,
      audience: base,
      wantAssertionsSigned: true,
      idpMetadata: {
        metadata: `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${entityId}"><IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><KeyDescriptor use="signing"><KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>${certificate}</X509Certificate></X509Data></KeyInfo></KeyDescriptor><SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${origin}/sso"/></IDPSSODescriptor></EntityDescriptor>`,
      },
      spMetadata: {
        metadata: `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${base}"><SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><AssertionConsumerService index="0" isDefault="true" Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${acs(base, providerId)}"/></SPSSODescriptor></EntityDescriptor>`,
      },
    }),
    /** The form this provider posts back once somebody has signed in there. */
    answers(
      requestUrl: string,
      base: string,
      providerId: string,
      person: { nameId: string; email: string },
    ): Record<string, string> {
      const query = new URL(requestUrl).searchParams;
      const request = inflateRawSync(
        Buffer.from(query.get("SAMLRequest") ?? "", "base64"),
      ).toString();
      const inResponseTo = /\bID="([^"]+)"/.exec(request)?.[1] ?? "";
      const at = (ms: number) => new Date(Date.now() + ms).toISOString();
      const assertionId = `_${randomUUID()}`;
      const recipient = acs(base, providerId);
      const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${at(0)}" Version="2.0"><saml:Issuer>${entityId}</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">${person.nameId}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${inResponseTo}" NotOnOrAfter="${at(300_000)}" Recipient="${recipient}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${at(-60_000)}" NotOnOrAfter="${at(300_000)}"><saml:AudienceRestriction><saml:Audience>${base}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${at(0)}" SessionIndex="${assertionId}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement><saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>${person.email}</saml:AttributeValue></saml:Attribute><saml:Attribute Name="displayName"><saml:AttributeValue>Newcomer</saml:AttributeValue></saml:Attribute></saml:AttributeStatement></saml:Assertion>`;
      const signer = new SignedXml({
        privateKey,
        publicCert: `-----BEGIN CERTIFICATE-----\n${certificate}\n-----END CERTIFICATE-----`,
        signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
        canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
      });
      signer.addReference({
        xpath: "/*",
        digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256",
        transforms: [
          "http://www.w3.org/2000/09/xmldsig#enveloped-signature",
          "http://www.w3.org/2001/10/xml-exc-c14n#",
        ],
      });
      signer.computeSignature(assertion, {
        location: { reference: "/*/*[local-name()='Issuer']", action: "after" },
      });
      const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" Destination="${recipient}" ID="_${randomUUID()}" InResponseTo="${inResponseTo}" IssueInstant="${at(0)}" Version="2.0"><saml:Issuer>${entityId}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${signer.getSignedXml()}</samlp:Response>`;
      return {
        SAMLResponse: Buffer.from(response).toString("base64"),
        RelayState: query.get("RelayState") ?? "",
      };
    },
  };
}
