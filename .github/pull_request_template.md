Please ensure your pull request adheres to the following guidelines:
- [ ] make sure to link the related issues in this description. Or if there's no issue created, make sure you 
  describe here the problem you're solving.
- [ ] when merging / squashing, make sure the fixed issue references are visible in the commits, for easy compilation of release notes

If the PR is changing the API specification:
- [ ] make sure you add a "Not implemented yet" note the endpoint description, if the implementation is not ready 
  yet. Ideally, return a 501 status code with a message explaining the feature is not implemented yet.
- [ ] make sure you add at least one example of the request and response.

If the PR is changing the API implementation or an entity exposed through the API:
- [ ] make sure you update the API specification and the examples to reflect the changes.

If the PR is introducing a new audit type:
- [ ] make sure you update the API specification with the type, schema of the audit result and an example

## ASO API parity

Follow the [ASO API parity rule](../CLAUDE.md#aso-api-parity) for ASO-facing changes.
- [ ] Assess and maintain equivalent [Mystique](https://github.com/Adobe-AEM-Sites/mystique) behavior: validation/errors, request/response semantics, authN/authZ and org boundaries, product entitlement/profile and RBAC where relevant.
- [ ] Link the counterpart PR/issue and evidence/tests; explain intentional differences, exceptions, or N/A with rationale (do not blindly copy implementations).
- [ ] Preserve remaining SpaceCat uses (auth-service, v1 autofix, internal S2S/read-only admin, LLMO/ACO); migration alone is not a reason to remove endpoints. Treat the [AuthN/AuthZ gap analysis](https://github.com/Adobe-AEM-Sites/mysticat-architecture/pull/140) as in progress, not all gaps closed.

## Related Issues


Thanks for contributing!
