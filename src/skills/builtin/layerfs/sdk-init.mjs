// Save this resource to a local .mjs file; execute using runtime_context's launcher.
// LayerFS 2.x (@layerfs/node) project.init only: no Git, Docker build, or hidden restore.

export default async function main({ client, defaultStore, defaultMachine, args }) {
  const [storeAndProject, sourceFolder, image, repository, commit] = args
  if (
    !storeAndProject ||
    !sourceFolder ||
    !repository ||
    !/^[a-f0-9]{40}$/.test(commit ?? '')
  ) {
    throw new Error(
      'Arguments: <store/project> <absolute-source-folder> <image-or-none> <repository-https-url> <commit-sha>',
    )
  }
  const projectRef = storeAndProject.includes('/')
    ? storeAndProject
    : `${defaultStore ?? 'default'}/${storeAndProject}`
  const [store, layerfsProject] = projectRef.split('/', 2)

  const initReceipt = await client.project.init(projectRef, sourceFolder, {
    detail: true,
    on_progress: (progress) => console.log(JSON.stringify({ progress })),
  })
  if (typeof initReceipt?.commit !== 'string' || !/^(?:[a-f0-9]{2})+$/.test(initReceipt.commit)) {
    throw new Error('Missing immutable LayerFS 2.x baseline commit from project.init')
  }

  console.log(
    JSON.stringify({
      store,
      layerfsProject,
      machine: initReceipt.machine ?? defaultMachine ?? 'linux-host',
      sandboxMode: image && image !== 'none' ? 'sandbox' : 'host',
      ...(image && image !== 'none' ? { image } : {}),
      baselineRef: initReceipt.commit,
      source: { repository, commit },
    }),
  )
}
